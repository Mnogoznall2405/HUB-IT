using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Hub.Desktop.Interop;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

/// <summary>
/// Focused unit coverage for the host-only mail intent boundary. These tests exist
/// because no end-to-end relay test can distinguish which headers the broker injected
/// host-side or race the grant rotation against the in-flight issuer round trip.
/// </summary>
public sealed class OpenCodeMailIntentTests
{
    private const string SessionA = "ses_0123456789abcdefghijklmnop";
    private const string SessionB = "ses_0123456789abcdefghijklmnoz";
    private const string BaseUri = "https://hub.corp.example";
    private static readonly Uri McpUri = new(BaseUri + "/api/v1/assistant/mcp");
    private const string Grant = "test-only-grant";
    private const string Authorization = "Bearer " + Grant;
    private const string ValidHandle = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ=";

    private sealed class FakeIssuerHandler : HttpMessageHandler
    {
        public int Calls;
        public int Status = 200;
        public string ResponseJson = "{\"handle\":\"" + ValidHandle + "\"}";
        public Func<Task>? BeforeRespond;
        public Uri? LastRequestUri;
        public HttpMethod? LastMethod;
        public string? LastBody;
        public string? LastAuthorization;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Calls++;
            LastRequestUri = request.RequestUri;
            LastMethod = request.Method;
            LastAuthorization = request.Headers.Authorization?.ToString();
            if (request.Content is not null)
            {
                LastBody = await request.Content.ReadAsStringAsync(cancellationToken);
            }

            if (BeforeRespond is not null)
            {
                await BeforeRespond();
            }

            return new HttpResponseMessage((HttpStatusCode)Status)
            {
                Content = new StringContent(ResponseJson, Encoding.UTF8, "application/json"),
            };
        }
    }

    private static OpenCodeAssistantGrantHeaderSource Headers() => new(Grant);

    private static OpenCodeMailIntents CreateIntents(OpenCodeAssistantGrantHeaderSource headers, FakeIssuerHandler handler)
        => new(new Uri(BaseUri), headers, new HttpClient(handler));

    private static OpenCodeEgressPermit Permit() => new()
    {
        MaxRequestBodyBytes = 256 * 1024,
        MaxResponseBodyBytes = 1024,
        TotalTimeout = TimeSpan.FromMinutes(5),
        InjectedHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["authorization"] = Authorization,
            ["x-hub-mail-client"] = "desktop-v1",
        },
        AllowedRequestHeaders = new HashSet<string>(StringComparer.OrdinalIgnoreCase),
        NetworkScope = OpenCodeEgressNetworkScope.PrivateNetworkAllowed,
    };

    private static byte[] PromptBody(string input, string text, string extra = "")
        => Encoding.UTF8.GetBytes($"{{\"id\":\"{input}\",\"text\":{JsonSerializer.Serialize(text)}{extra}}}");

    private static OpenCodeValidatedApiRequest Prompt(string session, string input, string text, string extra = "")
        => new(new OpenCodeApiRequestMetadata("POST", $"/api/session/{session}/prompt", [], PromptBody(input, text, extra)),
            OpenCodeValidatedEndpointKind.Prompt, session);

    private static byte[] McpCallBody(string session, string input, string method = "tools/call", string meta = "")
        => Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":\"r1\",\"method\":\"" + method + "\",\"params\":{\"name\":\"hub_office_action_mail_send_draft\",\"arguments\":{\"to\":[\"a@b.c\"]},"
            + (meta.Length > 0 ? meta : $"\"_meta\":{{\"ai.opencode/sessionID\":\"{session}\",\"hub/admittedInputID\":\"{input}\"}}")
            + "}}");

    private static OpenCodeEgressRequestMetadata McpMetadata(string method = "POST", Uri? url = null)
        => new(method, url ?? McpUri, []);

    [Fact]
    public void FactoryLeavesMailIntentsDisabledByDefault()
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri(BaseUri),
            new OpenCodeAssistantGrantEvidence("hubag1.test.test", "2099-01-01T00:00:00Z", "auto", ["auto"]));

        Assert.Null(runtime.MailIntents);
        Assert.DoesNotContain("hub_office_action_mail_send_draft", runtime.InstructionsMarkdown);
    }

    [Fact]
    public async Task FactoryEnablesMailIntentsOnlyWhenAdvertisedAndTransportMarked()
    {
        var profile = OpenCodeAssistantWebProfile.Disabled with { MailDraftIntent = true };
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri(BaseUri),
            new OpenCodeAssistantGrantEvidence("hubag1.test.test", "2099-01-01T00:00:00Z", "auto", ["auto"]),
            profile);

        Assert.NotNull(runtime.MailIntents);
        Assert.Contains("hub_office_action_mail_send_draft", runtime.InstructionsMarkdown);

        var decision = await runtime.EgressPolicy.EvaluateAsync(new OpenCodeEgressRequestMetadata("POST", McpUri, []));
        Assert.True(decision.IsAllowed);
        Assert.Equal("desktop-v1", decision.Permit!.InjectedHeaders["x-hub-mail-client"]);
        // Neither the transport marker nor the handle is ever an accepted input header.
        Assert.DoesNotContain("x-hub-mail-client", decision.Permit.AllowedRequestHeaders);
        Assert.DoesNotContain("x-hub-mail-intent", decision.Permit.AllowedRequestHeaders);

        var disabledRuntime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri(BaseUri),
            new OpenCodeAssistantGrantEvidence("hubag1.test.test", "2099-01-01T00:00:00Z", "auto", ["auto"]),
            OpenCodeAssistantWebProfile.Disabled);
        var disabledDecision = await disabledRuntime.EgressPolicy.EvaluateAsync(new OpenCodeEgressRequestMetadata("POST", McpUri, []));
        Assert.False(disabledDecision.Permit!.InjectedHeaders.ContainsKey("x-hub-mail-client"));
    }

    [Fact]
    public async Task IssuerEndpointIsNotAnEgressPathForTheSandbox()
    {
        var profile = OpenCodeAssistantWebProfile.Disabled with { MailDraftIntent = true };
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri(BaseUri),
            new OpenCodeAssistantGrantEvidence("hubag1.test.test", "2099-01-01T00:00:00Z", "auto", ["auto"]),
            profile);

        var decision = await runtime.EgressPolicy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST", new Uri(BaseUri + "/api/v1/assistant/mail-intents"), []));

        Assert.False(decision.IsAllowed);
    }

    [Fact]
    public async Task ApprovedStockPromptBindsOnceAndCachesTheHandleForRetries()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);

        // The positive path goes through the real relay validator: the stock composer
        // body carries content-type, canonical ids and a full recipient address, and the
        // normalized shape it produces is what the matcher must accept.
        const string text = "Подготовь письмо на ivanov@example.org: привет, напомни про отчёт";
        var stockBody = Encoding.UTF8.GetBytes(
            "{\"id\":\"msg_alpha1\",\"text\":" + JsonSerializer.Serialize(text) + ",\"delivery\":\"steer\"}");
        Assert.True(OpenCodeApiPolicy.TryValidate(
            "POST",
            "/api/session/" + SessionA + "/prompt",
            [new KeyValuePair<string, string>("content-type", "application/json")],
            stockBody,
            @"C:\Users\Test\AppData\Local\Packages\HubIT.OC1.test\workspace\project",
            new OpenCodeApiPolicyOptions(),
            out var validated,
            out var rejection),
            rejection?.Message);
        Assert.Equal(OpenCodeValidatedEndpointKind.Prompt, validated!.Kind);

        Assert.True(intents.ObservePrompt(validated, approved: true));

        var permit = Permit();
        var body = McpCallBody(SessionA, "msg_alpha1");
        var bound = await intents.BindAsync(McpMetadata(), permit, body, CancellationToken.None);

        Assert.NotSame(permit, bound);
        Assert.Equal(ValidHandle, bound.InjectedHeaders["x-hub-mail-intent"]);
        Assert.False(permit.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(1, handler.Calls);

        // The issuer round trip hit the exact pinned endpoint with the exact scoped payload.
        Assert.Equal(new Uri(BaseUri + "/api/v1/assistant/mail-intents"), handler.LastRequestUri);
        Assert.Equal(HttpMethod.Post, handler.LastMethod);
        Assert.Equal(Authorization, handler.LastAuthorization);
        using var issued = JsonDocument.Parse(handler.LastBody!);
        Assert.Equal(SessionA, issued.RootElement.GetProperty("session_id").GetString());
        Assert.Equal("msg_alpha1", issued.RootElement.GetProperty("input_id").GetString());
        Assert.Equal(text, issued.RootElement.GetProperty("trigger_text").GetString());

        var retry = await intents.BindAsync(McpMetadata(), permit, body, CancellationToken.None);
        Assert.Equal(ValidHandle, retry.InjectedHeaders["x-hub-mail-intent"]);
        Assert.Equal(1, handler.Calls);
    }

    [Fact]
    public async Task UnapprovedOrUnrelatedPromptNeverBinds()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);

        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "обычный вопрос"), approved: false));

        var bound = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(0, handler.Calls);
    }

    [Fact]
    public async Task NoIssuanceHappensBeforeTheExactMcpCall()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "Подготовь письмо на x@y.z: t"), approved: true));

        // Unrelated MCP traffic and non-MCP egress never trigger the issuer.
        var other = await intents.BindAsync(McpMetadata(), Permit(),
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"r9\",\"method\":\"tools/call\",\"params\":{\"name\":\"hub_me_equipment\",\"arguments\":{}}}"), CancellationToken.None);
        Assert.False(other.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(0, handler.Calls);
    }

    [Theory]
    [InlineData("7", true)]
    [InlineData("8", false)]
    [InlineData("\"7\"", false)]
    [InlineData("null", false)]
    [InlineData("7,\"other\":1", false)]
    [InlineData("7,\"progressToken\":7", false)]
    public async Task StockProgressMustMatchTheRpcIdWithoutReplacingEitherCorrelationId(string progress, bool expected)
    {
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(Headers(), handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "Подготовь письмо на ivanov@example.org"), true));
        var body = Encoding.UTF8.GetBytes($$"""
            {"jsonrpc":"2.0","id":7,"method":"tools/call","params":{
              "name":"hub_office_action_mail_send_draft","arguments":{},
              "_meta":{"ai.opencode/sessionID":"{{SessionA}}","hub/admittedInputID":"msg_alpha1","progressToken":{{progress}}}
            }
            }
            """);
        var bound = await intents.BindAsync(McpMetadata(), Permit(), body, CancellationToken.None);
        Assert.Equal(expected, bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(expected ? 1 : 0, handler.Calls);
    }

    public static IEnumerable<object?[]> NonMatchingMcpShapes()
    {
        yield return [Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"r1\",\"method\":\"tools/call\",\"params\":{\"name\":\"hub_office_action_mail_send_draft\"}}"), "no meta"];
        yield return [Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":null,\"method\":\"tools/call\",\"params\":{\"name\":\"hub_office_action_mail_send_draft\",\"_meta\":{\"ai.opencode/sessionID\":\"" + SessionA + "\",\"hub/admittedInputID\":\"msg_alpha1\"}}}"), "null id"];
        yield return [Encoding.UTF8.GetBytes("[{\"jsonrpc\":\"2.0\",\"id\":\"r1\",\"method\":\"tools/call\",\"params\":{\"name\":\"hub_office_action_mail_send_draft\",\"_meta\":{\"ai.opencode/sessionID\":\"" + SessionA + "\",\"hub/admittedInputID\":\"msg_alpha1\"}}}]"), "batch"];
        yield return [McpCallBody(SessionB, "msg_alpha1"), "wrong session"];
        yield return [McpCallBody(SessionA, "msg_other9"), "wrong input"];
        yield return [Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"r1\",\"method\":\"tools/call\",\"params\":{\"name\":\"hub_office_action_mail_send_draft\",\"arguments\":{\"to\":[\"x@y.z\"]},\"_meta\":{\"ai.opencode/sessionID\":\"" + SessionA + "\"}}}"), "arguments only without admitted input"];
        yield return [Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"r1\",\"method\":\"tools/call\",\"params\":{\"name\":\"hub_office_action_mail_send_draft\",\"_meta\":{\"ai.opencode/sessionID\":\"" + SessionA + "\",\"hub/admittedInputID\":\"msg_alpha1\",\"extra\":\"x\"}}}"), "extra meta key"];
        yield return [Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"jsonrpc\":\"2.0\",\"id\":\"r1\",\"method\":\"tools/call\",\"params\":{\"name\":\"hub_office_action_mail_send_draft\",\"_meta\":{\"ai.opencode/sessionID\":\"" + SessionA + "\",\"hub/admittedInputID\":\"msg_alpha1\"}}}"), "duplicate root property"];
    }

    [Theory]
    [MemberData(nameof(NonMatchingMcpShapes))]
    public async Task NonExactMcpShapesNeverBind(byte[] body, string caseName)
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "Подготовь письмо на x@y.z: t"), approved: true));

        var bound = await intents.BindAsync(McpMetadata(), Permit(), body, CancellationToken.None);

        Assert.False(bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"), caseName);
        Assert.Equal(0, handler.Calls);
    }

    [Fact]
    public async Task WrongMethodOrOriginNeverBinds()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "Подготовь письмо на x@y.z: t"), approved: true));
        var body = McpCallBody(SessionA, "msg_alpha1");

        foreach (var metadata in new[]
        {
            McpMetadata(method: "GET"),
            McpMetadata(url: new Uri("https://evil.example/api/v1/assistant/mcp")),
            McpMetadata(url: new Uri(BaseUri + "/api/v1/assistant/mcp?x=1")),
            McpMetadata(url: new Uri(BaseUri + "/api/v1/assistant/mail-intents")),
        })
        {
            var bound = await intents.BindAsync(metadata, Permit(), body, CancellationToken.None);
            Assert.False(bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"), metadata.Url?.ToString() + metadata.Method);
        }

        Assert.Equal(0, handler.Calls);
    }

    [Fact]
    public void StockSteerAndMirroredDisplayTextArms()
    {
        var intents = CreateIntents(Headers(), new FakeIssuerHandler());
        Assert.True(intents.ObservePrompt(
            Prompt(SessionA, "msg_alpha1", "текст", ",\"delivery\":\"steer\",\"metadata\":{\"displayText\":\"текст\"}"), approved: true));
        // Null delivery is the stock alternative form.
        Assert.True(intents.ObservePrompt(
            Prompt(SessionA, "msg_beta2", "текст", ",\"delivery\":null"), approved: true));
    }

    [Theory]
    [InlineData(",\"delivery\":\"queue\"")]
    [InlineData(",\"resume\":false")]
    [InlineData(",\"files\":[{\"x\":1}]")]
    [InlineData(",\"agents\":[\"a\"]")]
    [InlineData(",\"skills\":[\"s\"]")]
    [InlineData(",\"metadata\":{\"displayText\":\"other\"}")]
    [InlineData(",\"metadata\":{\"automation\":{\"x\":1}}")]
    [InlineData(",\"metadata\":{\"attachments\":[{\"f\":1}]}")]
    [InlineData(",\"metadata\":{\"comments\":[{\"c\":1}]}")]
    public void NonStockPromptShapesCannotArm(string extra)
    {
        var intents = CreateIntents(Headers(), new FakeIssuerHandler());
        Assert.False(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "текст", extra), approved: true));
    }

    [Fact]
    public void EmptyOrOversizedTextCannotArm()
    {
        var intents = CreateIntents(Headers(), new FakeIssuerHandler());
        Assert.False(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", ""), approved: true));
        Assert.False(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", new string('x', 16_001)), approved: true));
        // Non-approved ordinary prompts are never a new restriction on the relay.
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", ""), approved: false));
    }

    [Fact]
    public async Task DuplicateIdWithChangedTextInvalidatesInsteadOfRebinding()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);

        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "первый текст"), approved: true));
        Assert.False(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "изменённый текст"), approved: true));

        var bound = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(0, handler.Calls);
    }

    [Fact]
    public async Task IdenticalRetryKeepsTheOriginalApproval()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        var prompt = Prompt(SessionA, "msg_alpha1", "один и тот же текст");

        Assert.True(intents.ObservePrompt(prompt, approved: true));
        Assert.True(intents.ObservePrompt(prompt, approved: true));

        var bound = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.Equal(ValidHandle, bound.InjectedHeaders["x-hub-mail-intent"]);

        // After issuance the plaintext is gone, yet the byte-identical approved retry must
        // still match the fingerprint and must not drop the cached approval.
        Assert.True(intents.ObservePrompt(prompt, approved: true));
        var retryBound = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.Equal(ValidHandle, retryBound.InjectedHeaders["x-hub-mail-intent"]);
        Assert.Equal(1, handler.Calls);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task OrdinaryChangedTextResubmitDropsTheApproval(bool large)
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "одобренный текст"), approved: true));

        // The ordinary relay path stays unrestricted (returns true) but the mismatched
        // fingerprint kills the stale authority; nothing new is minted either way.
        var changed = large ? new string('Я', 65536) : "подменённый текст";
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", changed), approved: false));

        var bound = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(0, handler.Calls);
    }

    [Fact]
    public async Task OrdinaryIdenticalRetryPreservesTheApproval()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        var prompt = Prompt(SessionA, "msg_alpha1", "один и тот же текст");
        Assert.True(intents.ObservePrompt(prompt, approved: true));

        Assert.True(intents.ObservePrompt(prompt, approved: false));

        var bound = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.Equal(ValidHandle, bound.InjectedHeaders["x-hub-mail-intent"]);
    }

    [Fact]
    public async Task GrantRotationBeforeBindFailsClosed()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "текст"), approved: true));

        intents.Clear();

        var bound = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(0, handler.Calls);
    }

    [Fact]
    public async Task GrantRotationDuringIssuerRoundTripFailsClosed()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler
        {
            BeforeRespond = () =>
            {
                headers.UpdateGrant("rotated-test-grant");
                return Task.CompletedTask;
            },
        };
        var intents = CreateIntents(headers, handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "текст"), approved: true));

        var bound = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);

        Assert.False(bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(1, handler.Calls);
    }

    [Fact]
    public async Task InvalidationStopsArmingAndBinding()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "текст"), approved: true));

        intents.Invalidate();

        Assert.False(intents.ObservePrompt(Prompt(SessionA, "msg_beta2", "текст"), approved: true));
        var bound = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(0, handler.Calls);
    }

    [Theory]
    [InlineData(409)]
    [InlineData(500)]
    public async Task IssuerFailureDropsTheEntryAndFailsClosed(int status)
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler { Status = status };
        var intents = CreateIntents(headers, handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "текст"), approved: true));

        var bound = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(1, handler.Calls);

        // The dropped entry never retries the issuance silently.
        var again = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(again.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(1, handler.Calls);
    }

    [Fact]
    public async Task MalformedIssuerResponseFailsClosed()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler { ResponseJson = "{\"handle\":\"too-short\"}" };
        var intents = CreateIntents(headers, handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "текст"), approved: true));

        var bound = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
    }

    [Fact]
    public async Task ForgetDropsOnlyTheMatchingRegistration()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        var forgotten = Prompt(SessionA, "msg_alpha1", "текст один");
        var kept = Prompt(SessionA, "msg_beta2", "текст два");
        Assert.True(intents.ObservePrompt(forgotten, approved: true));
        Assert.True(intents.ObservePrompt(kept, approved: true));

        intents.Forget(forgotten);

        var boundDropped = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(boundDropped.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        var boundKept = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_beta2"), CancellationToken.None);
        Assert.Equal(ValidHandle, boundKept.InjectedHeaders["x-hub-mail-intent"]);
    }

    [Fact]
    public async Task CancelSessionDropsOnlyThatSession()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "текст один"), approved: true));
        Assert.True(intents.ObservePrompt(Prompt(SessionB, "msg_beta2", "текст два"), approved: true));

        intents.CancelSession(SessionA);

        var dropped = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(dropped.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        var kept = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionB, "msg_beta2"), CancellationToken.None);
        Assert.Equal(ValidHandle, kept.InjectedHeaders["x-hub-mail-intent"]);
    }

    [Fact]
    public async Task MismatchedPermitGrantNeverBinds()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "текст"), approved: true));

        var foreignPermit = Permit() with
        {
            InjectedHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                ["authorization"] = "Bearer someone-else",
                ["x-hub-mail-client"] = "desktop-v1",
            },
        };
        var bound = await intents.BindAsync(McpMetadata(), foreignPermit, McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(bound.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(0, handler.Calls);
    }

    [Fact]
    public void PendingBoundKeepsOrdinaryRelayUnaffected()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        // Saturate the pending table: approvals stop, ordinary prompts still pass.
        for (var index = 0; index < 16; index++)
        {
            Assert.True(intents.ObservePrompt(Prompt(SessionA, $"msg_n{index}x", "текст"), approved: true));
        }

        Assert.False(intents.ObservePrompt(Prompt(SessionA, "msg_overflow", "текст"), approved: true));
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_overflow2", "текст"), approved: false));
    }

    [Fact]
    public async Task CancelOwnerDropsOnlyThatOwnersPendingsAndKeepsTheSeenSet()
    {
        var headers = Headers();
        var handler = new FakeIssuerHandler();
        var intents = CreateIntents(headers, handler);
        var ownerA = new object();
        var ownerB = new object();

        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "Подготовь письмо на x@y.z: a"), approved: true, ownerA));
        Assert.True(intents.ObservePrompt(Prompt(SessionA, "msg_beta2", "Подготовь письмо на x@y.z: b"), approved: true, ownerB));

        intents.CancelOwner(ownerA);

        // The cancelled window's pending never mints authority, and no issuer round trip happens.
        var boundA = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_alpha1"), CancellationToken.None);
        Assert.False(boundA.InjectedHeaders.ContainsKey("x-hub-mail-intent"));
        Assert.Equal(0, handler.Calls);

        // The seen-set survives owner cancellation: the same input id never re-mints fresh authority.
        Assert.False(intents.ObservePrompt(Prompt(SessionA, "msg_alpha1", "Подготовь письмо на x@y.z: a"), approved: true, ownerA));

        // The peer window's approval is completely unaffected.
        var boundB = await intents.BindAsync(McpMetadata(), Permit(), McpCallBody(SessionA, "msg_beta2"), CancellationToken.None);
        Assert.Equal(ValidHandle, boundB.InjectedHeaders["x-hub-mail-intent"]);
        Assert.Equal(1, handler.Calls);
    }
}

/// <summary>Top-level envelope parsing for the trusted approve marker.</summary>
public sealed class OpenCodeMailDraftOnceProtocolTests
{
    private const string EnvelopePrefix = "{\"type\":\"opencode.apiRequest\",\"version\":1,\"requestId\":\"req_0123456789abcdef0123456789abcdef\",\"instanceId\":\"0123456789abcdef0123456789abcdef\"";

    private static string Envelope(string method, string path, string? marker)
        => EnvelopePrefix + ",\"method\":\"" + method + "\",\"path\":\"" + path + "\"" + marker + "}";

    [Fact]
    public void MailDraftOnceParsesOnExactPromptRoute()
    {
        var json = Envelope("POST", "/api/session/ses_0123456789abcdefghijklmnop/prompt", ",\"mailDraftOnce\":true");

        Assert.True(Hub.Desktop.Interop.DesktopBridgeProtocol.TryParseInbound(json, out var parsed));
        Assert.True(parsed.OpenCodeApi!.MailDraftOnce);
    }

    [Fact]
    public void MailDraftOnceToleratesPromptQuerySuffix()
    {
        var json = Envelope("POST", "/api/session/ses_0123456789abcdefghijklmnop/prompt?x=1", ",\"mailDraftOnce\":true");

        Assert.True(Hub.Desktop.Interop.DesktopBridgeProtocol.TryParseInbound(json, out var parsed));
        Assert.True(parsed.OpenCodeApi!.MailDraftOnce);
    }

    [Fact]
    public void AbsentMarkerDefaultsToFalse()
    {
        var json = Envelope("POST", "/api/session/ses_0123456789abcdefghijklmnop/prompt", null);

        Assert.True(Hub.Desktop.Interop.DesktopBridgeProtocol.TryParseInbound(json, out var parsed));
        Assert.False(parsed.OpenCodeApi!.MailDraftOnce);
    }

    [Theory]
    [InlineData("GET", "/api/session/ses_0123456789abcdefghijklmnop/prompt", "true")]
    [InlineData("POST", "/api/session/ses_0123456789abcdefghijklmnop/message", "true")]
    [InlineData("POST", "/api/session", "true")]
    [InlineData("POST", "/api/session/ses_0123456789abcdefghijklmnop/prompt", "false")]
    [InlineData("POST", "/api/session/ses_0123456789abcdefghijklmnop/prompt", "1")]
    [InlineData("POST", "/api/session/ses_0123456789abcdefghijklmnop/prompt", "\"true\"")]
    public void MailDraftOnceRejectedOnWrongRouteOrNonBoolean(string method, string path, string literal)
    {
        var json = Envelope(method, path, ",\"mailDraftOnce\":" + literal);

        Assert.False(Hub.Desktop.Interop.DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Fact]
    public void DuplicateMarkerIsRejected()
    {
        var json = Envelope("POST", "/api/session/ses_0123456789abcdefghijklmnop/prompt", ",\"mailDraftOnce\":true,\"mailDraftOnce\":true");

        Assert.False(Hub.Desktop.Interop.DesktopBridgeProtocol.TryParseInbound(json, out _));
    }
}
