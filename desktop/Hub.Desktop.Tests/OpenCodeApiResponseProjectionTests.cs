using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeApiResponseProjectionTests
{
    private static readonly TimeSpan TestTimeout = TimeSpan.FromSeconds(5);
    private const string RootSessionId = "ses_0123456789abcdefABCDEF0123";
    private const string ChildSessionId = "ses_1123456789abcdefABCDEF0123";
    private const string GrandchildSessionId = "ses_2123456789abcdefABCDEF0123";
    private const string OtherSessionId = "ses_3123456789abcdefABCDEF0123";

    [Fact]
    public void ProviderProjectionKeepsOnlyGuiFieldsAndStripsSecretOverlays()
    {
        const string secretKey = "sk-test-only-provider";
        const string secretBaseUrl = "https://secret-upstream.example.internal";
        const string secretHeader = "Bearer test-only-provider-header";
        var bodyText = """
            {
              "location": {
                "directory": "C:\\workspace\\project",
                "project": { "canonical": "C:\\workspace\\project" }
              },
              "data": [
                {
                  "id": "anthropic",
                  "canonical": "anthropic",
                  "integrationID": "anthropic-connect",
                  "name": "Anthropic",
                  "activation": "enabled",
                  "package": "@ai-sdk/anthropic",
                  "compatibility": { "maxTokensField": "max_tokens" },
                  "settings": {
                    "apiKey": "__SECRET_KEY__",
                    "baseURL": "__SECRET_BASE_URL__",
                    "region": "internal"
                  },
                  "headers": { "Authorization": "__SECRET_HEADER__" },
                  "body": { "apiKey": "__SECRET_KEY__" },
                  "futureLeakField": "drop-me"
                }
              ],
              "futureTopLevel": "drop-me"
            }
            """;
        var body = Encoding.UTF8.GetBytes(bodyText
            .Replace("__SECRET_KEY__", secretKey, StringComparison.Ordinal)
            .Replace("__SECRET_BASE_URL__", secretBaseUrl, StringComparison.Ordinal)
            .Replace("__SECRET_HEADER__", secretHeader, StringComparison.Ordinal));

        var projected = OpenCodeApiResponseProjection.ProjectCatalogBody(OpenCodeCatalogProjectionKind.ProviderList, body);
        var projectedText = Encoding.UTF8.GetString(projected);
        using var document = JsonDocument.Parse(projected);
        var root = document.RootElement;

        Assert.Equal("C:\\workspace\\project", root.GetProperty("location").GetProperty("directory").GetString());
        Assert.False(root.GetProperty("location").TryGetProperty("project", out _));
        var provider = root.GetProperty("data").EnumerateArray().Single();
        Assert.Equal(["id", "canonical", "integrationID", "name"], provider.EnumerateObject().Select(property => property.Name).ToArray());
        Assert.Equal("anthropic", provider.GetProperty("id").GetString());
        Assert.Equal("anthropic-connect", provider.GetProperty("integrationID").GetString());
        Assert.DoesNotContain(secretKey, projectedText, StringComparison.Ordinal);
        Assert.DoesNotContain(secretBaseUrl, projectedText, StringComparison.Ordinal);
        Assert.DoesNotContain(secretHeader, projectedText, StringComparison.Ordinal);
        Assert.DoesNotContain("futureLeakField", projectedText, StringComparison.Ordinal);
    }

    [Fact]
    public void ModelProjectionKeepsPickerShapeAndStripsProviderMergedSecretsFromModelAndVariants()
    {
        const string secretKey = "sk-test-only-model";
        const string secretBaseUrl = "https://model-secret.example.internal";
        var bodyText = """
            {
              "location": { "directory": "C:\\workspace\\project" },
              "data": [
                {
                  "id": "claude-sonnet",
                  "modelID": "claude-sonnet-4-5",
                  "providerID": "anthropic",
                  "canonical": "anthropic",
                  "type": "chat",
                  "family": "claude",
                  "name": "Claude Sonnet",
                  "compatibility": {
                    "reasoningField": "reasoning_content",
                    "maxTokensField": "max_completion_tokens",
                    "requireFinishReason": true
                  },
                  "package": "@ai-sdk/anthropic",
                  "settings": { "apiKey": "__SECRET_KEY__", "baseURL": "__SECRET_BASE_URL__", "temperature": 0.2 },
                  "headers": { "x-api-key": "__SECRET_KEY__" },
                  "body": { "organization": "secret-org" },
                  "capabilities": {
                    "tools": true,
                    "freeform": ["json"],
                    "input": ["text", "image", "pdf"],
                    "output": ["text"],
                    "temperature": true
                  },
                  "variants": [
                    {
                      "id": "none",
                      "settings": { "apiKey": "__SECRET_KEY__", "effort": "none" },
                      "headers": { "x-api-key": "__SECRET_KEY__" },
                      "body": { "secret": true }
                    },
                    {
                      "id": "high",
                      "settings": { "effort": "high", "baseURL": "__SECRET_BASE_URL__" }
                    }
                  ],
                  "experimental": {
                    "speed": { "base": "claude-sonnet", "id": "fast", "faster": true },
                    "futureExperimental": "drop-me"
                  },
                  "time": { "released": 1760000000000 },
                  "cost": [
                    {
                      "input": 3,
                      "output": 15,
                      "cache": { "read": 0.3, "write": 3.75 }
                    }
                  ],
                  "status": "active",
                  "enabled": true,
                  "limit": { "context": 200000, "input": 64000, "output": 64000 }
                }
              ]
            }
            """;
        var body = Encoding.UTF8.GetBytes(bodyText
            .Replace("__SECRET_KEY__", secretKey, StringComparison.Ordinal)
            .Replace("__SECRET_BASE_URL__", secretBaseUrl, StringComparison.Ordinal));

        var projected = OpenCodeApiResponseProjection.ProjectCatalogBody(OpenCodeCatalogProjectionKind.ModelList, body);
        var projectedText = Encoding.UTF8.GetString(projected);
        using var document = JsonDocument.Parse(projected);
        var model = document.RootElement.GetProperty("data").EnumerateArray().Single();

        Assert.Equal("claude-sonnet", model.GetProperty("id").GetString());
        Assert.Equal("claude-sonnet-4-5", model.GetProperty("modelID").GetString());
        Assert.Equal("anthropic", model.GetProperty("providerID").GetString());
        Assert.Equal("claude", model.GetProperty("family").GetString());
        Assert.True(model.GetProperty("capabilities").GetProperty("tools").GetBoolean());
        Assert.Equal("pdf", model.GetProperty("capabilities").GetProperty("input").EnumerateArray().Select(item => item.GetString()!).Last());
        Assert.Equal("reasoning_content", model.GetProperty("compatibility").GetProperty("reasoningField").GetString());
        Assert.False(model.GetProperty("compatibility").TryGetProperty("maxTokensField", out _));
        Assert.Equal(["none", "high"], model.GetProperty("variants").EnumerateArray().Select(variant => variant.GetProperty("id").GetString()!).ToArray());
        Assert.Equal(["id"], model.GetProperty("variants")[0].EnumerateObject().Select(property => property.Name).ToArray());
        Assert.Equal("fast", model.GetProperty("experimental").GetProperty("speed").GetProperty("id").GetString());
        Assert.Equal(200000, model.GetProperty("limit").GetProperty("context").GetInt32());
        Assert.Equal(15, model.GetProperty("cost")[0].GetProperty("output").GetDouble());
        Assert.True(model.GetProperty("enabled").GetBoolean());
        Assert.False(model.TryGetProperty("settings", out _));
        Assert.False(model.TryGetProperty("headers", out _));
        Assert.False(model.TryGetProperty("body", out _));
        Assert.False(model.TryGetProperty("canonical", out _));
        Assert.False(model.TryGetProperty("type", out _));
        Assert.False(model.GetProperty("experimental").TryGetProperty("futureExperimental", out _));
        Assert.DoesNotContain(secretKey, projectedText, StringComparison.Ordinal);
        Assert.DoesNotContain(secretBaseUrl, projectedText, StringComparison.Ordinal);
    }

    [Fact]
    public void ModelProjectionDropsUnknownKeysRecursivelyInsideAllowlistedNestedObjects()
    {
        const string nestedSecret = "SENTINEL-NESTED-SECRET";
        var body = Encoding.UTF8.GetBytes("""
            {
              "location": { "directory": "C:\\workspace\\project" },
              "data": [
                {
                  "id": "chat",
                  "modelID": "chat-api",
                  "providerID": "hub",
                  "name": "Chat",
                  "capabilities": {
                    "tools": true,
                    "freeform": ["regex"],
                    "input": ["text"],
                    "output": ["text"],
                    "temperature": true,
                    "apiKey": "SENTINEL-NESTED-SECRET",
                    "nested": { "secret": "SENTINEL-NESTED-SECRET", "array": [{ "apiKey": "SENTINEL-NESTED-SECRET" }] }
                  },
                  "variants": [],
                  "experimental": {
                    "speed": {
                      "base": "chat",
                      "id": "fast",
                      "faster": true,
                      "apiKey": "SENTINEL-NESTED-SECRET",
                      "nested": [{ "secret": "SENTINEL-NESTED-SECRET" }]
                    },
                    "future": { "apiKey": "SENTINEL-NESTED-SECRET" }
                  },
                  "time": { "released": 1760000000000, "apiKey": "SENTINEL-NESTED-SECRET" },
                  "cost": [
                    {
                      "tier": { "type": "context", "size": 200000, "apiKey": "SENTINEL-NESTED-SECRET" },
                      "input": 3,
                      "output": 15,
                      "cache": { "read": 0.3, "write": 3.75, "apiKey": "SENTINEL-NESTED-SECRET" },
                      "apiKey": "SENTINEL-NESTED-SECRET",
                      "unknownArray": [{ "apiKey": "SENTINEL-NESTED-SECRET" }]
                    }
                  ],
                  "status": "active",
                  "enabled": true,
                  "limit": {
                    "context": 200000,
                    "input": 64000,
                    "output": 64000,
                    "apiKey": "SENTINEL-NESTED-SECRET",
                    "nested": { "secret": "SENTINEL-NESTED-SECRET" }
                  }
                }
              ]
            }
            """);

        var projected = OpenCodeApiResponseProjection.ProjectCatalogBody(OpenCodeCatalogProjectionKind.ModelList, body);
        var projectedText = Encoding.UTF8.GetString(projected);
        using var document = JsonDocument.Parse(projected);
        var model = document.RootElement.GetProperty("data").EnumerateArray().Single();
        var capabilities = model.GetProperty("capabilities");
        var speed = model.GetProperty("experimental").GetProperty("speed");
        var time = model.GetProperty("time");
        var cost = model.GetProperty("cost")[0];
        var cache = cost.GetProperty("cache");
        var tier = cost.GetProperty("tier");
        var limit = model.GetProperty("limit");

        Assert.Equal(["tools", "freeform", "input", "output", "temperature"], capabilities.EnumerateObject().Select(property => property.Name).ToArray());
        Assert.Equal(["base", "id", "faster"], speed.EnumerateObject().Select(property => property.Name).ToArray());
        Assert.Equal(["released"], time.EnumerateObject().Select(property => property.Name).ToArray());
        Assert.Equal(["tier", "input", "output", "cache"], cost.EnumerateObject().Select(property => property.Name).ToArray());
        Assert.Equal(["type", "size"], tier.EnumerateObject().Select(property => property.Name).ToArray());
        Assert.Equal(["read", "write"], cache.EnumerateObject().Select(property => property.Name).ToArray());
        Assert.Equal(["context", "input", "output"], limit.EnumerateObject().Select(property => property.Name).ToArray());
        Assert.DoesNotContain(nestedSecret, projectedText, StringComparison.Ordinal);
    }

    [Fact]
    public void ModelProjectionFailsClosedWhenAnAllowlistedScalarArrayContainsObjects()
    {
        var body = Encoding.UTF8.GetBytes("""
            {
              "location": { "directory": "C:\\workspace\\project" },
              "data": [
                {
                  "id": "chat",
                  "modelID": "chat-api",
                  "providerID": "hub",
                  "name": "Chat",
                  "capabilities": {
                    "tools": true,
                    "input": ["text", { "apiKey": "SENTINEL-ARRAY-SECRET" }],
                    "output": ["text"]
                  },
                  "variants": [],
                  "time": { "released": 0 },
                  "cost": [],
                  "status": "active",
                  "enabled": true,
                  "limit": { "context": 1000, "output": 100 }
                }
              ]
            }
            """);

        var failure = Assert.Throws<OpenCodePipeBrokerException>(() =>
            OpenCodeApiResponseProjection.ProjectCatalogBody(OpenCodeCatalogProjectionKind.ModelList, body));
        Assert.Equal("projection-invalid-response", failure.Code);
    }

    [Fact]
    public void ModelDefaultProjectionAppliesTheSameRewriteAndPreservesNull()
    {
        var modelListBody = Encoding.UTF8.GetBytes("""
            {
              "location": { "directory": "C:\\workspace\\project" },
              "data": {
                "id": "mock",
                "modelID": "mock-api",
                "providerID": "mock",
                "name": "Mock",
                "settings": { "apiKey": "default-secret" },
                "capabilities": { "tools": false, "input": ["text"], "output": ["text"] },
                "variants": [{ "id": "none", "settings": { "apiKey": "default-secret" } }],
                "time": { "released": 0 },
                "cost": [],
                "status": "active",
                "enabled": true,
                "limit": { "context": 1000, "output": 100 }
              }
            }
            """);

        var projected = OpenCodeApiResponseProjection.ProjectCatalogBody(OpenCodeCatalogProjectionKind.ModelDefault, modelListBody);
        using var document = JsonDocument.Parse(projected);
        Assert.Equal("mock", document.RootElement.GetProperty("data").GetProperty("id").GetString());
        Assert.False(document.RootElement.GetProperty("data").TryGetProperty("settings", out _));
        Assert.Equal(["id"], document.RootElement.GetProperty("data").GetProperty("variants")[0].EnumerateObject().Select(property => property.Name).ToArray());
        Assert.DoesNotContain("default-secret", Encoding.UTF8.GetString(projected), StringComparison.Ordinal);

        var nullBody = Encoding.UTF8.GetBytes("""{"location":{"directory":"C:\\workspace\\project"},"data":null}""");
        var projectedNull = OpenCodeApiResponseProjection.ProjectCatalogBody(OpenCodeCatalogProjectionKind.ModelDefault, nullBody);
        using var nullDocument = JsonDocument.Parse(projectedNull);
        Assert.Equal(JsonValueKind.Null, nullDocument.RootElement.GetProperty("data").ValueKind);
    }

    [Fact]
    public void AgentProjectionRewritesRequestAndPermissionsWithoutBreakingGuiShape()
    {
        const string systemPromptSecret = "secret system prompt internals";
        const string requestSecret = "sk-test-only-agent";
        var bodyText = """
            {
              "location": { "directory": "C:\\workspace\\project" },
              "data": [
                {
                  "id": "build",
                  "name": "Build",
                  "model": {
                    "id": "claude-sonnet",
                    "providerID": "anthropic",
                    "variant": "high",
                    "apiKey": "__REQUEST_SECRET__"
                  },
                  "request": {
                    "settings": { "apiKey": "__REQUEST_SECRET__", "baseURL": "https://agent-secret.internal", "temperature": 0.7 },
                    "headers": { "Authorization": "Bearer __REQUEST_SECRET__" },
                    "body": { "apiKey": "__REQUEST_SECRET__" }
                  },
                  "system": "__SYSTEM_SECRET__",
                  "instructions": "hidden instructions",
                  "description": "Writes code",
                  "mode": "primary",
                  "hidden": false,
                  "color": "#ff00aa",
                  "steps": 12,
                  "permissions": [
                    { "action": "read", "resource": "*.env", "effect": "ask" }
                  ]
                }
              ]
            }
            """;
        var body = Encoding.UTF8.GetBytes(bodyText
            .Replace("__REQUEST_SECRET__", requestSecret, StringComparison.Ordinal)
            .Replace("__SYSTEM_SECRET__", systemPromptSecret, StringComparison.Ordinal));

        var projected = OpenCodeApiResponseProjection.ProjectCatalogBody(OpenCodeCatalogProjectionKind.AgentList, body);
        var projectedText = Encoding.UTF8.GetString(projected);
        using var document = JsonDocument.Parse(projected);
        var agent = document.RootElement.GetProperty("data").EnumerateArray().Single();

        Assert.Equal("build", agent.GetProperty("id").GetString());
        Assert.Equal("primary", agent.GetProperty("mode").GetString());
        Assert.False(agent.GetProperty("hidden").GetBoolean());
        Assert.Equal(JsonValueKind.Object, agent.GetProperty("request").ValueKind);
        Assert.Equal(JsonValueKind.Object, agent.GetProperty("request").GetProperty("settings").ValueKind);
        Assert.Empty(agent.GetProperty("request").GetProperty("settings").EnumerateObject());
        Assert.Empty(agent.GetProperty("request").GetProperty("headers").EnumerateObject());
        Assert.Empty(agent.GetProperty("request").GetProperty("body").EnumerateObject());
        Assert.Equal(JsonValueKind.Array, agent.GetProperty("permissions").ValueKind);
        Assert.Empty(agent.GetProperty("permissions").EnumerateArray());
        Assert.Equal("high", agent.GetProperty("model").GetProperty("variant").GetString());
        Assert.False(agent.GetProperty("model").TryGetProperty("apiKey", out _));
        Assert.False(agent.TryGetProperty("system", out _));
        Assert.False(agent.TryGetProperty("instructions", out _));
        Assert.False(agent.TryGetProperty("steps", out _));
        Assert.DoesNotContain(systemPromptSecret, projectedText, StringComparison.Ordinal);
        Assert.DoesNotContain(requestSecret, projectedText, StringComparison.Ordinal);
    }

    [Fact]
    public void CatalogProjectionFailsClosedForMalformedJsonAndWrongWireShape()
    {
        var malformed = Assert.Throws<OpenCodePipeBrokerException>(() =>
            OpenCodeApiResponseProjection.ProjectCatalogBody(OpenCodeCatalogProjectionKind.ProviderList, "{not-json"u8.ToArray()));
        Assert.Equal("projection-invalid-response", malformed.Code);

        var wrongShape = Assert.Throws<OpenCodePipeBrokerException>(() =>
            OpenCodeApiResponseProjection.ProjectCatalogBody(OpenCodeCatalogProjectionKind.AgentList, """{"data":{}}"""u8.ToArray()));
        Assert.Equal("projection-invalid-response", wrongShape.Code);
    }

    [Fact]
    public async Task SseProjectionPassesHandshakeHeartbeatAndOwnedEventsWhileDroppingNoiseMalformedAndForeignSessions()
    {
        var tracker = new OpenCodeSessionFamilyTracker();
        OpenCodeApiResponseProjection.BeginCreateSessionTracking(CreateSessionRequest(RootSessionId), tracker)!
            .Complete(created: true, responseSessionId: RootSessionId);
        var connected = SseFrame(EventJson("server.connected"));
        var heartbeat = ": heartbeat\n\n";
        var ownedStarted = SseFrame(SessionEventJson("session.execution.started", RootSessionId));
        var ownedSucceeded = SseFrame(SessionEventJson("session.execution.succeeded", RootSessionId));
        var providerUpdated = SseFrame(EventJson("provider.updated"));
        var input =
            connected
            + heartbeat
            + ownedStarted
            + providerUpdated
            + SseFrame("{\"id\":\"evt_bad\",\"created\":1,\"type\":\"provider.updated\",\"data\":{\"apiKey\":\"catalog-secret\"}}")
            + SseFrame(SessionEventJson("pty.created", RootSessionId))
            + SseFrame(EventJson("rpc.plugin.secret"))
            + SseFrame(SessionEventJson("session.idle", RootSessionId))
            + SseFrame(SessionEventJson("session.shell.started", RootSessionId))
            + "data: {not-json\n\n"
            + SseFrame(SessionEventJson("session.execution.started", OtherSessionId))
            + ownedSucceeded;

        var projected = await ProjectSseAsync(tracker, Encoding.UTF8.GetBytes(input));

        Assert.Equal(connected + heartbeat + ownedStarted + providerUpdated + ownedSucceeded, projected);
        Assert.DoesNotContain("catalog-secret", projected, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SseProjectionReassemblesUtf8FramesSplitAcrossChunkBoundaries()
    {
        var tracker = new OpenCodeSessionFamilyTracker();
        OpenCodeApiResponseProjection.BeginCreateSessionTracking(CreateSessionRequest(RootSessionId), tracker)!
            .Complete(created: true, responseSessionId: RootSessionId);
        var textEvent = "{\"id\":\"evt_unicode\",\"created\":1,\"type\":\"session.text.delta\",\"data\":{\"sessionID\":\""
            + RootSessionId
            + "\",\"assistantMessageID\":\"msg_abcd\",\"ordinal\":0,\"delta\":\"привет ☃\"}}";
        var input = ": heartbeat\r\n\r\n" + SseFrame(textEvent).Replace("\n", "\r\n", StringComparison.Ordinal);
        var bytes = Encoding.UTF8.GetBytes(input);
        var chunks = bytes.Select(value => new[] { value }).ToArray();

        var projected = await ProjectSseAsync(tracker, chunks);

        Assert.Equal(input, projected);
    }

    [Fact]
    public async Task SseProjectionDropsInvalidUtf8AndMultiLineDataBlocksThenContinues()
    {
        var tracker = new OpenCodeSessionFamilyTracker();
        var valid = SseFrame(EventJson("server.connected"));
        var multiLineData =
            "data: " + EventJson("server.connected") + "\n"
            + "data: " + EventJson("server.connected") + "\n\n";
        var invalidUtf8Block = Encoding.UTF8.GetBytes("data: {\"type\":\"server.connected\",\"data\":{},\"bad\":\"")
            .Concat(new byte[] { 0xFF, 0xFE })
            .Concat(Encoding.UTF8.GetBytes("\"}\n\n"))
            .ToArray();
        var input = invalidUtf8Block
            .Concat(Encoding.UTF8.GetBytes(multiLineData))
            .Concat(Encoding.UTF8.GetBytes(valid))
            .ToArray();

        var projected = await ProjectSseAsync(tracker, input);

        Assert.Equal(valid, projected);
    }

    [Fact]
    public async Task SseMcpStatusInvalidatesOnlyPinnedServersInTheIsolatedDirectory()
    {
        const string directory = @"C:\workspace\project";
        var valid = SseFrame("""
            {"id":"evt_status","created":1,"type":"mcp.status.changed","location":{"directory":"C:\\workspace\\project"},"data":{"server":"hub"}}
            """);
        var input = valid
            + valid.Replace("\"hub\"", "\"unapproved\"", StringComparison.Ordinal)
            + valid.Replace("workspace", "foreign", StringComparison.Ordinal)
            + valid.Replace("\"server\":", "\"error\":\"private-error\",\"server\":", StringComparison.Ordinal)
            + valid.Replace("\"created\":", "\"metadata\":{\"private\":true},\"created\":", StringComparison.Ordinal);
        var projector = new OpenCodeSseEventProjector(new OpenCodeSessionFamilyTracker(), 1024 * 1024, directory);

        var blocks = await projector.AppendAsync(Encoding.UTF8.GetBytes(input), default);

        Assert.Equal(valid, Encoding.UTF8.GetString(Assert.Single(blocks)));
    }

    [Fact]
    public async Task SseSessionFamilyProjectionAdmitsTrackedRootChildChainAndStopsDescendantsAfterDelete()
    {
        var tracker = new OpenCodeSessionFamilyTracker();
        _ = OpenCodeApiResponseProjection.BeginCreateSessionTracking(CreateSessionRequest(RootSessionId), tracker);
        var rootCreated = SseFrame(SessionCreatedJson(RootSessionId, parentSessionId: null));
        var childCreated = SseFrame(SessionCreatedJson(ChildSessionId, RootSessionId));
        var grandchildCreated = SseFrame(SessionCreatedJson(GrandchildSessionId, ChildSessionId));
        var foreignCreated = SseFrame(SessionCreatedJson(OtherSessionId, parentSessionId: null));
        var childText = SseFrame(SessionEventJson("session.text.delta", ChildSessionId));
        var rootDeleted = SseFrame(SessionEventJson("session.deleted", RootSessionId));
        var childAfterDelete = SseFrame(SessionEventJson("session.text.delta", ChildSessionId));
        var input = rootCreated + childCreated + grandchildCreated + foreignCreated + childText + rootDeleted + childAfterDelete;

        var projected = await ProjectSseAsync(tracker, Encoding.UTF8.GetBytes(input));

        Assert.Equal(rootCreated + childCreated + grandchildCreated + childText + rootDeleted, projected);
    }

    [Fact]
    public async Task SseSessionCreatedForAnonymousCreateWaitsForCreateResponseCorrelation()
    {
        var tracker = new OpenCodeSessionFamilyTracker(new FrozenTimeProvider());
        var tracking = OpenCodeApiResponseProjection.BeginCreateSessionTracking(
            new OpenCodeApiRequestMetadata("POST", "/api/session", [], null),
            tracker)!;
        var projector = new OpenCodeSseEventProjector(tracker, 1024 * 1024);
        var frame = Encoding.UTF8.GetBytes(SseFrame(SessionCreatedJson(RootSessionId, parentSessionId: null)));

        var appendTask = projector.AppendAsync(frame, default).AsTask();
        Assert.False(appendTask.IsCompleted);

        tracking.Complete(created: true, responseSessionId: RootSessionId);
        var blocks = await appendTask.WaitAsync(TestTimeout);
        Assert.Single(blocks);
        Assert.Equal(frame, blocks[0]);
    }

    private sealed class FrozenTimeProvider : TimeProvider
    {
        public override long GetTimestamp() => 0;

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period) =>
            base.CreateTimer(callback, state, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
    }

    [Fact]
    public async Task SseSubagentJobCanRegisterChildBeforeItsCreatedEvent()
    {
        var tracker = new OpenCodeSessionFamilyTracker();
        OpenCodeApiResponseProjection.BeginCreateSessionTracking(CreateSessionRequest(RootSessionId), tracker)!
            .Complete(created: true, responseSessionId: RootSessionId);
        var job = "{\"id\":\"evt_job\",\"created\":1,\"type\":\"experimental.job.updated\",\"data\":{\"info\":{\"kind\":\"subagent\",\"id\":\"job_1\",\"sessionID\":\""
            + RootSessionId
            + "\",\"childSessionID\":\""
            + ChildSessionId
            + "\",\"status\":\"running\",\"agent\":\"build\",\"description\":\"child\",\"time\":{\"started\":1}}}}";
        var jobFrame = SseFrame(job);
        var childText = SseFrame(SessionEventJson("session.text.delta", ChildSessionId));

        var projected = await ProjectSseAsync(tracker, Encoding.UTF8.GetBytes(jobFrame + childText));

        Assert.Equal(jobFrame + childText, projected);
    }

    [Fact]
    public async Task EventStreamDecorationStreamsBeforeUpstreamCompletionPassesHeartbeatVerbatimAndStripsFramingHeaders()
    {
        var inner = new ControlledApiStream();
        var tracker = new OpenCodeSessionFamilyTracker();
        var decorated = OpenCodeApiResponseProjection.Decorate(
            inner.Stream,
            new OpenCodeApiRequestMetadata("GET", "/api/event", []),
            CreateOptions(),
            tracker,
            createSessionTracking: null);
        inner.StartResponse(new OpenCodeApiResponseMetadata(
            200,
            "OK",
            [
                new KeyValuePair<string, string>("content-type", "text/event-stream"),
                new KeyValuePair<string, string>("content-length", "999999"),
                new KeyValuePair<string, string>("transfer-encoding", "chunked"),
            ]));
        var connected = Encoding.UTF8.GetBytes(SseFrame(EventJson("server.connected")));

        inner.Write(connected[..7]);
        Assert.False(decorated.ResponseStart.IsCompletedSuccessfully && decorated.Body.Completion.IsCompleted);
        inner.Write(connected[7..]);
        var first = await decorated.Body.ReadAsync().AsTask().WaitAsync(TestTimeout);

        Assert.Equal(connected, first);
        Assert.False(decorated.Completion.IsCompleted);
        var metadata = await decorated.ResponseStart.WaitAsync(TestTimeout);
        Assert.DoesNotContain(metadata.Headers, header => string.Equals(header.Key, "content-length", StringComparison.OrdinalIgnoreCase));
        Assert.DoesNotContain(metadata.Headers, header => string.Equals(header.Key, "transfer-encoding", StringComparison.OrdinalIgnoreCase));

        var heartbeat = Encoding.UTF8.GetBytes(": heartbeat\n\n");
        inner.Write(heartbeat[..3]);
        inner.Write(heartbeat[3..]);
        var heartbeatChunk = await decorated.Body.ReadAsync().AsTask().WaitAsync(TestTimeout);
        Assert.Equal(heartbeat, heartbeatChunk);

        inner.CompleteSuccess();
        await decorated.Completion.WaitAsync(TestTimeout);
    }

    [Fact]
    public async Task SseProjectionForwardsProduction243HandshakeVerbatimAcrossChunkSplittings()
    {
        // Exact bytes captured from the pinned 2.4.3 runtime in the QA AppContainer, including the
        // absent `created` field and the subscription-scoped stream identifier.
        const string connectedFrame = "data: {\"id\":\"evt_231d3adea001Ni25ESvSjhMkmf\",\"type\":\"server.connected\",\"data\":{\"stream\":\"ecfedef3-96df-47b4-96fa-09cc3ca5e7e2\"}}\n\n";
        const string heartbeatFrame = ": heartbeat\n\n";
        var sequence = connectedFrame + heartbeatFrame;
        var bytes = Encoding.UTF8.GetBytes(sequence);

        foreach (var splitting in new Func<byte[], byte[][]>[]
        {
            source => new[] { source },
            source => new[] { source[..7], source[7..] },
            source => bytes.Select(value => new[] { value }).ToArray(),
            source => new[] { source[..(connectedFrame.Length - 1)], source[(connectedFrame.Length - 1)..] },
        })
        {
            var projected = await ProjectSseAsync(new OpenCodeSessionFamilyTracker(), splitting(bytes));
            Assert.Equal(sequence, projected);
        }
    }

    [Fact]
    public async Task SseProjectionDrops243HandshakeWhenStreamSubscriptionIdIsMalformed()
    {
        var valid = SseFrame("{\"id\":\"evt_a\",\"type\":\"server.connected\",\"data\":{\"stream\":\"ecfedef3-96df-47b4-96fa-09cc3ca5e7e2\"}}");
        var extraProperty = SseFrame("{\"id\":\"evt_b\",\"type\":\"server.connected\",\"data\":{\"stream\":\"ecfedef3-96df-47b4-96fa-09cc3ca5e7e2\",\"extra\":1}}");
        var badCharacters = SseFrame("{\"id\":\"evt_c\",\"type\":\"server.connected\",\"data\":{\"stream\":\"ecfe def3\"}}");
        var empty = SseFrame("{\"id\":\"evt_d\",\"type\":\"server.connected\",\"data\":{\"stream\":\"\"}}");
        var input = extraProperty + badCharacters + empty + valid;

        var projected = await ProjectSseAsync(new OpenCodeSessionFamilyTracker(), Encoding.UTF8.GetBytes(input));

        Assert.Equal(valid, projected);
    }

    [Fact]
    public async Task EventStreamDecorationBuffersHandshakeWrittenBeforeConsumerAttaches()
    {
        // The desktop relay pump awaits ResponseStart before it starts reading the body, while the
        // shim emits server.connected within milliseconds of the headers. Every byte written in
        // that window must survive verbatim and in order once consumption begins.
        var inner = new ControlledApiStream();
        var decorated = OpenCodeApiResponseProjection.Decorate(
            inner.Stream,
            new OpenCodeApiRequestMetadata("GET", "/api/event", []),
            CreateOptions(),
            new OpenCodeSessionFamilyTracker(),
            createSessionTracking: null);
        inner.StartResponse(new OpenCodeApiResponseMetadata(200, "OK", [new KeyValuePair<string, string>("content-type", "text/event-stream")]));
        var connected = Encoding.UTF8.GetBytes(SseFrame("{\"id\":\"evt_e\",\"type\":\"server.connected\",\"data\":{\"stream\":\"ecfedef3-96df-47b4-96fa-09cc3ca5e7e2\"}}"));
        var heartbeat = Encoding.UTF8.GetBytes(": heartbeat\n\n");
        inner.Write(connected);
        inner.Write(heartbeat);

        var metadata = await decorated.ResponseStart.WaitAsync(TestTimeout);
        Assert.Equal(200, metadata.Status);
        var first = await decorated.Body.ReadAsync().AsTask().WaitAsync(TestTimeout);
        var second = await decorated.Body.ReadAsync().AsTask().WaitAsync(TestTimeout);

        Assert.Equal(connected, first);
        Assert.Equal(heartbeat, second);
    }

    [Fact]
    public async Task CatalogDecorationFixesContentLengthAndRemovesTransferEncodingAfterProjection()
    {
        var inner = new ControlledApiStream();
        var tracker = new OpenCodeSessionFamilyTracker();
        var decorated = OpenCodeApiResponseProjection.Decorate(
            inner.Stream,
            new OpenCodeApiRequestMetadata("GET", "/api/provider", []),
            CreateOptions(),
            tracker,
            createSessionTracking: null);
        var body = Encoding.UTF8.GetBytes("""
            {"location":{"directory":"C:\\workspace\\project"},"data":[{"id":"mock","name":"Mock","activation":"enabled","package":"pkg","settings":{"apiKey":"catalog-secret"},"headers":{"x-api-key":"catalog-secret"},"body":{"apiKey":"catalog-secret"}}]}
            """);
        inner.StartResponse(new OpenCodeApiResponseMetadata(
            200,
            "OK",
            [
                new KeyValuePair<string, string>("content-type", "application/json"),
                new KeyValuePair<string, string>("content-length", body.Length.ToString()),
                new KeyValuePair<string, string>("transfer-encoding", "chunked"),
            ]));
        inner.Write(body[..13]);
        inner.Write(body[13..]);
        inner.CompleteSuccess();

        var metadata = await decorated.ResponseStart.WaitAsync(TestTimeout);
        var projectedBody = await decorated.Body.ReadAsync().AsTask().WaitAsync(TestTimeout);
        await decorated.Completion.WaitAsync(TestTimeout);

        Assert.Equal(projectedBody.Length.ToString(), metadata.Headers.Single(header => header.Key == "content-length").Value);
        Assert.DoesNotContain(metadata.Headers, header => string.Equals(header.Key, "transfer-encoding", StringComparison.OrdinalIgnoreCase));
        Assert.DoesNotContain("catalog-secret", Encoding.UTF8.GetString(projectedBody), StringComparison.Ordinal);
        using var document = JsonDocument.Parse(projectedBody);
        Assert.Equal(["id", "name"], document.RootElement.GetProperty("data")[0].EnumerateObject().Select(property => property.Name).ToArray());
    }

    [Fact]
    public async Task CatalogDecorationFailsMalformedSuccessResponses()
    {
        var inner = new ControlledApiStream();
        var decorated = OpenCodeApiResponseProjection.Decorate(
            inner.Stream,
            new OpenCodeApiRequestMetadata("GET", "/api/agent", []),
            CreateOptions(),
            new OpenCodeSessionFamilyTracker(),
            createSessionTracking: null);
        inner.StartResponse(new OpenCodeApiResponseMetadata(200, "OK", [new KeyValuePair<string, string>("content-type", "application/json")]));
        inner.Write("{malformed"u8.ToArray());
        inner.CompleteSuccess();

        var failure = await Assert.ThrowsAsync<OpenCodePipeBrokerException>(async () => await decorated.ResponseStart.WaitAsync(TestTimeout));
        Assert.Equal("projection-invalid-response", failure.Code);
        await Assert.ThrowsAsync<OpenCodePipeBrokerException>(async () => await decorated.Completion.WaitAsync(TestTimeout));
    }

    [Theory]
    [InlineData("/api/provider")]
    [InlineData("/api/model")]
    [InlineData("/api/model/default")]
    [InlineData("/api/agent")]
    public async Task CatalogDecorationSanitizesUpstreamErrorBodiesHeadersAndStatusText(string path)
    {
        const string upstreamSecret = "SENTINEL-UPSTREAM-ERROR-SECRET";
        var inner = new ControlledApiStream();
        var decorated = OpenCodeApiResponseProjection.Decorate(
            inner.Stream,
            new OpenCodeApiRequestMetadata("GET", path, []),
            CreateOptions(),
            new OpenCodeSessionFamilyTracker(),
            createSessionTracking: null);
        var upstreamBody = Encoding.UTF8.GetBytes(
            "{\"error\":{\"message\":\"provider failed\",\"internals\":{\"apiKey\":\""
            + upstreamSecret
            + "\",\"path\":\"C:\\\\secret\\\\config.json\"}}}");
        inner.StartResponse(new OpenCodeApiResponseMetadata(
            502,
            "Bad Gateway " + upstreamSecret,
            [
                new KeyValuePair<string, string>("content-type", "application/json"),
                new KeyValuePair<string, string>("x-upstream-secret", upstreamSecret),
                new KeyValuePair<string, string>("content-length", "999999"),
            ]));
        inner.Write(upstreamBody[..17]);
        inner.Write(upstreamBody[17..]);
        inner.CompleteSuccess();

        var metadata = await decorated.ResponseStart.WaitAsync(TestTimeout);
        var body = await ReadAllBodyAsync(decorated);
        await decorated.Completion.WaitAsync(TestTimeout);
        var bodyText = Encoding.UTF8.GetString(body);

        Assert.Equal(502, metadata.Status);
        Assert.Equal("Bad Gateway", metadata.StatusText);
        Assert.Equal(["content-type", "content-length"], metadata.Headers.Select(header => header.Key).ToArray());
        Assert.Equal(body.Length.ToString(), metadata.Headers.Single(header => header.Key == "content-length").Value);
        Assert.DoesNotContain(upstreamSecret, metadata.StatusText, StringComparison.Ordinal);
        Assert.DoesNotContain(metadata.Headers, header => header.Value.Contains(upstreamSecret, StringComparison.Ordinal));
        Assert.DoesNotContain(upstreamSecret, bodyText, StringComparison.Ordinal);
        using var document = JsonDocument.Parse(body);
        Assert.Equal(502, document.RootElement.GetProperty("status").GetInt32());
        Assert.Equal("The upstream OpenCode request failed.", document.RootElement.GetProperty("message").GetString());
        Assert.Equal(2, document.RootElement.EnumerateObject().Count());
    }

    [Fact]
    public async Task EventStreamDecorationSanitizesNonSuccessResponsesInsteadOfForwardingUpstreamJson()
    {
        const string upstreamSecret = "SENTINEL-EVENT-ERROR-SECRET";
        var inner = new ControlledApiStream();
        var decorated = OpenCodeApiResponseProjection.Decorate(
            inner.Stream,
            new OpenCodeApiRequestMetadata("GET", "/api/event", []),
            CreateOptions(),
            new OpenCodeSessionFamilyTracker(),
            createSessionTracking: null);
        var upstreamBody = Encoding.UTF8.GetBytes(
            "{\"type\":\"error\",\"message\":\"event bus failed\",\"apiKey\":\""
            + upstreamSecret
            + "\"}");
        inner.StartResponse(new OpenCodeApiResponseMetadata(
            500,
            "Internal Server Error " + upstreamSecret,
            [
                new KeyValuePair<string, string>("content-type", "application/json"),
                new KeyValuePair<string, string>("x-upstream-secret", upstreamSecret),
            ]));
        inner.Write(upstreamBody);
        inner.CompleteSuccess();

        var metadata = await decorated.ResponseStart.WaitAsync(TestTimeout);
        var body = await ReadAllBodyAsync(decorated);
        await decorated.Completion.WaitAsync(TestTimeout);
        var bodyText = Encoding.UTF8.GetString(body);

        Assert.Equal(500, metadata.Status);
        Assert.Equal("Internal Server Error", metadata.StatusText);
        Assert.Equal(["content-type", "content-length"], metadata.Headers.Select(header => header.Key).ToArray());
        Assert.DoesNotContain(upstreamSecret, bodyText, StringComparison.Ordinal);
        Assert.DoesNotContain(metadata.Headers, header => header.Value.Contains(upstreamSecret, StringComparison.Ordinal));
        using var document = JsonDocument.Parse(body);
        Assert.Equal(500, document.RootElement.GetProperty("status").GetInt32());
        Assert.Equal("The upstream OpenCode request failed.", document.RootElement.GetProperty("message").GetString());
    }

    [Fact]
    public async Task DecoratedStreamCancellationPropagatesToInnerStream()
    {
        var inner = new ControlledApiStream();
        var decorated = OpenCodeApiResponseProjection.Decorate(
            inner.Stream,
            new OpenCodeApiRequestMetadata("GET", "/api/event", []),
            CreateOptions(),
            new OpenCodeSessionFamilyTracker(),
            createSessionTracking: null);
        inner.StartResponse(new OpenCodeApiResponseMetadata(200, "OK", [new KeyValuePair<string, string>("content-type", "text/event-stream")]));

        decorated.Cancel();

        Assert.Equal(1, inner.CancelCount);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await decorated.Completion.WaitAsync(TestTimeout));
    }

    private static OpenCodePipeBrokerOptions CreateOptions()
    {
        return new OpenCodePipeBrokerOptions
        {
            IsolatedWorkingDirectory = @"C:\workspace\project",
        };
    }

    private static OpenCodeApiRequestMetadata CreateSessionRequest(string sessionId)
    {
        return new OpenCodeApiRequestMetadata(
            "POST",
            "/api/session",
            [new KeyValuePair<string, string>("content-type", "application/json")],
            Encoding.UTF8.GetBytes("{\"id\":\"" + sessionId + "\"}"));
    }

    private static async Task<byte[]> ReadAllBodyAsync(OpenCodeApiStream stream)
    {
        using var output = new MemoryStream();
        await foreach (var chunk in stream.Body.ReadAllAsync())
        {
            output.Write(chunk, 0, chunk.Length);
        }

        return output.ToArray();
    }

    private static async Task<string> ProjectSseAsync(OpenCodeSessionFamilyTracker tracker, params byte[][] chunks)
    {
        var projector = new OpenCodeSseEventProjector(tracker, 1024 * 1024);
        var output = new StringBuilder();
        foreach (var bytes in chunks)
        {
            foreach (var block in await projector.AppendAsync(bytes, default))
            {
                output.Append(Encoding.UTF8.GetString(block));
            }
        }

        return output.ToString();
    }

    private static string EventJson(string type)
    {
        return "{\"id\":\"evt_test\",\"created\":1,\"type\":\"" + type + "\",\"data\":{}}";
    }

    private static string SessionEventJson(string type, string sessionId)
    {
        return "{\"id\":\"evt_test\",\"created\":1,\"type\":\"" + type + "\",\"data\":{\"sessionID\":\"" + sessionId + "\"}}";
    }

    private static string SessionCreatedJson(string sessionId, string? parentSessionId)
    {
        var parent = parentSessionId is null ? string.Empty : ",\"parentID\":\"" + parentSessionId + "\"";
        return "{\"id\":\"evt_test\",\"created\":1,\"type\":\"session.created\",\"data\":{\"sessionID\":\""
            + sessionId
            + "\",\"projectID\":\"prj_test\",\"location\":{\"directory\":\"C:\\\\workspace\\\\project\"},\"slug\":\"test\",\"version\":\"2.4.2\""
            + parent
            + "}}";
    }

    private static string SseFrame(string json)
    {
        return "data: " + json + "\n\n";
    }

    private sealed class ControlledApiStream
    {
        private readonly TaskCompletionSource<OpenCodeApiResponseMetadata> _responseStart = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource _completion = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly Channel<byte[]> _body = Channel.CreateUnbounded<byte[]>(new UnboundedChannelOptions
        {
            SingleReader = false,
            SingleWriter = true,
        });

        public ControlledApiStream()
        {
            Stream = new OpenCodeApiStream(
                1,
                _responseStart.Task,
                _body.Reader,
                _completion.Task,
                () =>
                {
                    CancelCount++;
                    var exception = new OperationCanceledException("The test inner stream was cancelled.");
                    _responseStart.TrySetCanceled();
                    _body.Writer.TryComplete(exception);
                    _completion.TrySetCanceled();
                });
        }

        public OpenCodeApiStream Stream { get; }
        public int CancelCount { get; private set; }

        public void StartResponse(OpenCodeApiResponseMetadata metadata)
        {
            Assert.True(_responseStart.TrySetResult(metadata));
        }

        public void Write(ReadOnlyMemory<byte> bytes)
        {
            Assert.True(_body.Writer.TryWrite(bytes.ToArray()));
        }

        public void CompleteSuccess()
        {
            _body.Writer.TryComplete();
            _completion.TrySetResult();
        }
    }
}
