using System.Text.Json;
using Hub.AgentIsolation;
using Hub.Desktop.Interop;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeAssistantRuntimeTests
{
    [Theory]
    [InlineData("https://hub.corp.example")]
    [InlineData("https://8.8.8.8")]
    public async Task GatewayRuleAlwaysPermitsPrivateNetworkBecauseItIsPinnedToTrustedHub(string baseUri)
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri(baseUri),
            new OpenCodeAssistantGrantEvidence(
                "hubag1.test-only-claims.test-only-sig",
                "2099-01-01T00:00:00Z",
                "auto",
                ["auto"]));
        var uri = new Uri(baseUri.TrimEnd('/') + "/api/v1/assistant/llm/v1/chat/completions");

        var decision = await runtime.EgressPolicy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            uri,
            [new KeyValuePair<string, string>("content-type", "application/json")]));

        Assert.True(decision.IsAllowed);
        Assert.NotNull(decision.Permit);
        Assert.Equal(OpenCodeEgressNetworkScope.PrivateNetworkAllowed, decision.Permit.NetworkScope);
        Assert.Equal(TimeSpan.FromMinutes(15), decision.Permit.TotalTimeout);
        Assert.Equal("Bearer hubag1.test-only-claims.test-only-sig", decision.Permit.InjectedHeaders["authorization"]);
    }

    [Fact]
    public async Task McpRulePermitsConditionalProtocolAndSessionHeadersWithoutExposingTheGrant()
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri("https://hub.corp.example"),
            new OpenCodeAssistantGrantEvidence(
                "hubag1.test-only-claims.test-only-sig",
                "2099-01-01T00:00:00Z",
                "auto",
                ["auto"]));
        var uri = new Uri("https://hub.corp.example/api/v1/assistant/mcp");

        var decision = await runtime.EgressPolicy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            uri,
            [
                new KeyValuePair<string, string>("content-type", "application/json"),
                new KeyValuePair<string, string>("accept", "application/json, text/event-stream"),
                new KeyValuePair<string, string>("mcp-protocol-version", "2025-06-18"),
                new KeyValuePair<string, string>("mcp-session-id", "stateful-server-session"),
            ]));

        Assert.True(decision.IsAllowed);
        Assert.NotNull(decision.Permit);
        Assert.Equal(TimeSpan.FromMinutes(5), decision.Permit.TotalTimeout);
        Assert.Equal("Bearer hubag1.test-only-claims.test-only-sig", decision.Permit.InjectedHeaders["authorization"]);
        Assert.DoesNotContain(decision.Permit.InjectedHeaders, header => string.Equals(header.Key, "mcp-session-id", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public void GeneratedConfigIsExplicitStockLockdownWithoutMergeDependentFields()
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri("https://hub.corp.example"),
            new OpenCodeAssistantGrantEvidence(
                "hubag1.test-only-claims.test-only-sig",
                "2099-01-01T00:00:00Z",
                "auto",
                ["auto", "fast"]));

        using var document = JsonDocument.Parse(runtime.ConfigJson);
        var root = document.RootElement;
        Assert.Equal("disable", root.GetProperty("update").GetString());
        Assert.Equal("disabled", root.GetProperty("share").GetString());
        Assert.True(root.GetProperty("automations").GetBoolean());
        Assert.False(root.GetProperty("snapshots").GetBoolean());
        Assert.Empty(root.GetProperty("plugins").EnumerateArray());
        Assert.Empty(root.GetProperty("instructions").EnumerateArray());
        Assert.False(root.GetProperty("agents").GetProperty("build").TryGetProperty("instructions", out _));
        Assert.Equal("hub/auto", root.GetProperty("model").GetString());
        Assert.Equal("build", root.GetProperty("default_agent").GetString());
        Assert.Equal(1, root.GetProperty("experimental").GetProperty("subagent_depth").GetInt32());
        Assert.Equal("subagent", root.GetProperty("agents").GetProperty("general").GetProperty("mode").GetString());
        Assert.Equal("subagent", root.GetProperty("agents").GetProperty("explore").GetProperty("mode").GetString());

        var providers = root.GetProperty("providers");
        Assert.Single(providers.EnumerateObject());
        var hub = providers.GetProperty("hub");
        Assert.Equal("https://hub.corp.example/api/v1/assistant/llm/v1", hub.GetProperty("settings").GetProperty("baseURL").GetString());
        Assert.Equal("broker-injected-placeholder", hub.GetProperty("settings").GetProperty("apiKey").GetString());
        Assert.True(hub.GetProperty("models").TryGetProperty("auto", out _));
        Assert.True(hub.GetProperty("models").TryGetProperty("fast", out _));
        Assert.Equal("text", hub.GetProperty("models").GetProperty("auto").GetProperty("capabilities").GetProperty("input")[0].GetString());
        Assert.Equal(1600, root.GetProperty("media").GetProperty("image").GetProperty("max_width").GetInt32());
        Assert.Equal(1_700_000, root.GetProperty("media").GetProperty("image").GetProperty("max_base64_bytes").GetInt32());

        var deniedPermissions = root.GetProperty("permissions").EnumerateArray()
            .Where(rule => rule.GetProperty("effect").GetString() == "deny" && rule.GetProperty("resource").GetString() == "*")
            .Select(rule => rule.GetProperty("action").GetString())
            .ToHashSet(StringComparer.Ordinal);
        foreach (var action in new[] { "shell", "edit", "webfetch", "websearch", "external_directory" })
        {
            Assert.Contains(action, deniedPermissions);
        }

        foreach (var action in new[] { "question", "subagent" })
        {
            Assert.Contains(root.GetProperty("permissions").EnumerateArray(), rule =>
                rule.GetProperty("action").GetString() == action
                && rule.GetProperty("resource").GetString() == "*"
                && rule.GetProperty("effect").GetString() == "allow");
        }

        var policies = root.GetProperty("policies").EnumerateArray().ToArray();
        foreach (var action in new[] { "plugin.use", "mcp.use", "skill.use", "websearch.use", "integration.connect" })
        {
            Assert.Contains(policies, rule =>
                rule.GetProperty("action").GetString() == action
                && rule.GetProperty("resource").GetString() == "*"
                && rule.GetProperty("effect").GetString() == "deny");
        }

        Assert.Contains(policies, rule =>
            rule.GetProperty("action").GetString() == "provider.use"
            && rule.GetProperty("resource").GetString() == "opencode"
            && rule.GetProperty("effect").GetString() == "deny");
        Assert.Contains(policies, rule =>
            rule.GetProperty("action").GetString() == "provider.use"
            && rule.GetProperty("resource").GetString() == "hub"
            && rule.GetProperty("effect").GetString() == "allow");
    }

    [Theory]
    [InlineData("general")]
    [InlineData("explore")]
    public void ChildAgentCanReadButCannotPrepareWritesOrPromptForConsent(string agent)
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri("https://hub.corp.example"),
            new OpenCodeAssistantGrantEvidence(
                "hubag1.test-only-claims.test-only-sig", "2099-01-01T00:00:00Z", "auto", ["auto"]));
        using var document = JsonDocument.Parse(runtime.ConfigJson);
        var agents = document.RootElement.GetProperty("agents");
        Assert.False(agents.GetProperty("build").TryGetProperty("permissions", out _));
        var rules = agents.GetProperty(agent).GetProperty("permissions").EnumerateArray().ToArray();

        // OpenCode matches flattened tool IDs, including those dispatched via execute.
        bool Denied(string tool) => rules.Any(rule =>
            rule.GetProperty("effect").GetString() == "deny"
            && rule.GetProperty("resource").GetString() == "*"
            && System.IO.Enumeration.FileSystemName.MatchesSimpleExpression(
                rule.GetProperty("action").GetString(), tool, ignoreCase: false));

        foreach (var tool in new[]
        {
            "hub_hub_office_action_mail_send_draft", "hub_hub_chat_action_message_send_draft",
            "hub_hub_helpdesk_request_draft", "hub_hub_office_action_task_create_draft",
            "hub_hub_memory_save", "hub_hub_memory_forget", "docs_create_xlsx", "docs_edit_docx",
            "docs_fill_template", "docs_convert_document", "webfetch", "websearch", "browser",
            "question", "subagent", "automation_create", "automation_delete", "opencode_session_interrupt",
            "opencode_artifact_update", "opencode_worktree_create", "machine_copy", "machine_forward",
        })
        {
            Assert.True(Denied(tool), tool);
        }
        foreach (var tool in new[]
        {
            "read", "grep", "glob", "skill", "execute", "docs_read_document", "docs_extract_tables",
            "docs_inspect_template", "docs_validate_artifact", "hub_hub_memory_recall",
            "hub_hub_office_mail_search", "hub_hub_office_mail_get_message", "hub_hub_me_files_read",
            "automation_list", "opencode_session_read", "opencode_artifact_read", "machine_list",
        })
        {
            Assert.False(Denied(tool), tool);
        }
    }

    [Fact]
    public void InstructionsMaterializationReferencesSealedRuntimeFileWithoutChangingSharedRuntimeParts()
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri("https://hub.corp.example"),
            new OpenCodeAssistantGrantEvidence(
                "hubag1.test-only-claims.test-only-sig",
                "2099-01-01T00:00:00Z",
                "auto",
                ["auto"]));

        var materialized = runtime.WithInstructionsFile(@"C:\Users\Test\AppData\Local\HubIT.OC1.Session\runtime\agent-instructions.md");

        using var document = JsonDocument.Parse(materialized.ConfigJson);
        var instructions = document.RootElement.GetProperty("instructions").EnumerateArray().Select(item => item.GetString()!).ToArray();
        Assert.Equal(["C:/Users/Test/AppData/Local/HubIT.OC1.Session/runtime/agent-instructions.md"], instructions);
        Assert.Same(runtime.HeaderSource, materialized.HeaderSource);
        Assert.Same(runtime.EgressPolicy, materialized.EgressPolicy);
        using var bootstrapDocument = JsonDocument.Parse(runtime.ConfigJson);
        Assert.Empty(bootstrapDocument.RootElement.GetProperty("instructions").EnumerateArray());
    }

    [Fact]
    public void EmployeeContextComposesRussianPersonalizationAndExactSelfToolMapping()
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri("https://hub.corp.example"),
            new OpenCodeAssistantGrantEvidence(
                "hubag1.test-only-claims.test-only-sig",
                "2099-01-01T00:00:00Z",
                "auto",
                ["auto"])
            {
                Employee = new OpenCodeAssistantEmployeeContext(
                    "ivan.petrov",
                    "Иван Петров",
                    "Системный администратор",
                    "ИТ-отдел"),
            });

        Assert.Contains("Имя: Иван Петров", runtime.InstructionsMarkdown);
        Assert.Contains("Логин HUB: ivan.petrov", runtime.InstructionsMarkdown);
        Assert.Contains("Должность: Системный администратор", runtime.InstructionsMarkdown);
        Assert.Contains("Подразделение: ИТ-отдел", runtime.InstructionsMarkdown);
        Assert.Contains("`me.equipment`", runtime.InstructionsMarkdown);
        Assert.Contains("`office.tasks.search`", runtime.InstructionsMarkdown);
        Assert.Contains("областью `my`", runtime.InstructionsMarkdown);
        Assert.Contains("`me.files.search`", runtime.InstructionsMarkdown);
        Assert.Contains("input/", runtime.InstructionsMarkdown);
        Assert.Contains("output/<filename>", runtime.InstructionsMarkdown);
        Assert.Contains("artifact_ready_validated", runtime.InstructionsMarkdown);
        Assert.Contains("exactly once", runtime.InstructionsMarkdown);
        Assert.Contains("do not validate, read back, extract, inspect, re-create", runtime.InstructionsMarkdown);
        Assert.Contains("single create call", runtime.InstructionsMarkdown);
        Assert.Contains("not a request for a second validation pass", runtime.InstructionsMarkdown);
        Assert.Contains("me.equipment is the authoritative dataset", runtime.InstructionsMarkdown);
        Assert.DoesNotContain("Validate the document.", runtime.InstructionsMarkdown);
    }

    [Fact]
    public async Task EnabledWebProfileAddsExaProxyRuleAndBoundedPublicFetchWithoutWeakeningLockdown()
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri("https://hub.corp.example"),
            new OpenCodeAssistantGrantEvidence(
                "hubag1.test-only-claims.test-only-sig",
                "2099-01-01T00:00:00Z",
                "auto",
                ["auto"]),
            new OpenCodeAssistantWebProfile(
                Enabled: true,
                WebsearchEnabled: true,
                WebfetchEnabled: true,
                AuditEnabled: true,
                Provider: "exa",
                SearchConfigured: true,
                TimeoutSeconds: 25,
                MaxResponseBytes: 256 * 1024,
                PerUserHourlyLimit: 30,
                BlockedHostSuffixes: ["example-corp.test"]));

        using var document = JsonDocument.Parse(runtime.ConfigJson);
        var root = document.RootElement;
        Assert.Equal("exa", root.GetProperty("websearch").GetProperty("provider").GetString());
        Assert.Contains(root.GetProperty("permissions").EnumerateArray(), rule =>
            rule.GetProperty("action").GetString() == "websearch"
            && rule.GetProperty("effect").GetString() == "ask");
        Assert.Contains(root.GetProperty("permissions").EnumerateArray(), rule =>
            rule.GetProperty("action").GetString() == "webfetch"
            && rule.GetProperty("effect").GetString() == "ask");
        var policies = root.GetProperty("policies").EnumerateArray().ToArray();
        Assert.Contains(policies, rule =>
            rule.GetProperty("action").GetString() == "websearch.use"
            && rule.GetProperty("resource").GetString() == "exa"
            && rule.GetProperty("effect").GetString() == "allow");
        Assert.Contains(policies, rule =>
            rule.GetProperty("action").GetString() == "websearch.use"
            && rule.GetProperty("resource").GetString() == "*"
            && rule.GetProperty("effect").GetString() == "deny");

        var proxyDecision = await runtime.EgressPolicy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            new Uri("https://hub.corp.example/api/v1/assistant/websearch/exa/mcp"),
            [
                new KeyValuePair<string, string>("content-type", "application/json"),
                new KeyValuePair<string, string>("accept", "application/json, text/event-stream"),
            ]));
        Assert.True(proxyDecision.IsAllowed);
        Assert.Equal("Bearer " + "hubag1.test-only-claims.test-only-sig", proxyDecision.Permit!.InjectedHeaders["authorization"]);
        Assert.Equal(16 * 1024, proxyDecision.Permit.MaxRequestBodyBytes);

        var fetchDecision = await runtime.EgressPolicy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "GET",
            new Uri("https://learn.microsoft.com/dotnet/"),
            [new KeyValuePair<string, string>("accept", "text/html")]));
        Assert.True(fetchDecision.IsAllowed);
        Assert.Equal(OpenCodeEgressNetworkScope.PublicInternetOnly, fetchDecision.Permit!.NetworkScope);
        Assert.Equal(256 * 1024, fetchDecision.Permit.MaxResponseBodyBytes);
        Assert.Equal(TimeSpan.FromSeconds(25), fetchDecision.Permit.TotalTimeout);

        var internalDecision = await runtime.EgressPolicy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "GET",
            new Uri("https://portal.example-corp.test/"),
            [new KeyValuePair<string, string>("accept", "text/html")]));
        Assert.False(internalDecision.IsAllowed);
        Assert.Equal("web-host-internal", internalDecision.DenyCode);
        Assert.Equal("https://hub.corp.example/api/v1/assistant/websearch/exa/mcp", runtime.WebSearchEndpoint);
    }

    [Fact]
    public async Task PartiallyConfiguredWebProfileFailsClosed()
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri("https://hub.corp.example"),
            new OpenCodeAssistantGrantEvidence(
                "hubag1.test-only-claims.test-only-sig",
                "2099-01-01T00:00:00Z",
                "auto",
                ["auto"]),
            new OpenCodeAssistantWebProfile(true, true, true, true, "exa", false, 25, 256 * 1024, 30, []));

        using var document = JsonDocument.Parse(runtime.ConfigJson);
        Assert.False(document.RootElement.GetProperty("websearch").GetBoolean());
        Assert.Null(runtime.WebSearchEndpoint);
        var denied = await runtime.EgressPolicy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            new Uri("https://hub.corp.example/api/v1/assistant/websearch/exa/mcp"),
            [new KeyValuePair<string, string>("content-type", "application/json")]));
        Assert.False(denied.IsAllowed);
    }
}


public sealed class OpenCodeAssistantVisionRuntimeTests
{
    [Fact]
    public async Task VisionCapabilityComesOnlyFromServerProfileAndGatewayPermitUsesAlignedBudget()
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri("https://hub.corp.example"),
            new OpenCodeAssistantGrantEvidence(
                "hubag1.test-only-claims.test-only-sig",
                "2099-01-01T00:00:00Z",
                "auto",
                ["auto", "fast"])
            {
                ModelAttachments = new Dictionary<string, bool>
                {
                    ["auto"] = true,
                    ["fast"] = false,
                },
            });

        using var document = JsonDocument.Parse(runtime.ConfigJson);
        var models = document.RootElement.GetProperty("providers").GetProperty("hub").GetProperty("models");
        Assert.Equal(
            ["text", "image"],
            models.GetProperty("auto").GetProperty("capabilities").GetProperty("input").EnumerateArray().Select(item => item.GetString()!).ToArray());
        Assert.Equal(
            ["text"],
            models.GetProperty("fast").GetProperty("capabilities").GetProperty("input").EnumerateArray().Select(item => item.GetString()!).ToArray());

        var decision = await runtime.EgressPolicy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            new Uri("https://hub.corp.example/api/v1/assistant/llm/v1/chat/completions"),
            [new KeyValuePair<string, string>("content-type", "application/json")]));
        Assert.Equal(32 * 1024 * 1024, decision.Permit!.MaxRequestBodyBytes);

        var mcpDecision = await runtime.EgressPolicy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            new Uri("https://hub.corp.example/api/v1/assistant/mcp"),
            [new KeyValuePair<string, string>("content-type", "application/json")]));
        Assert.Equal(256 * 1024, mcpDecision.Permit!.MaxRequestBodyBytes);
    }

    [Fact]
    public void ServerDeliveredInstructionsReplaceTheCompiledFallback()
    {
        var serverDocument = "# Server instructions\n\nUse only the structured tool.\n";
        var profile = OpenCodeAssistantWebProfile.Disabled with
        {
            MailDraftIntent = true,
            InstructionsMarkdown = serverDocument,
        };

        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri("https://hub.corp.example"),
            new OpenCodeAssistantGrantEvidence("hubag1.test.test", "2099-01-01T00:00:00Z", "auto", ["auto"]),
            profile);

        Assert.Equal(serverDocument, runtime.InstructionsMarkdown);
        // The compiled mail block must not append on top of the server document:
        // the server composes the mail section conditionally itself.
        Assert.DoesNotContain("## Новое письмо через HUB", runtime.InstructionsMarkdown);
    }

    [Fact]
    public void CompiledFallbackInstructionsKeepTheMailBlockWithoutServerDocument()
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri("https://hub.corp.example"),
            new OpenCodeAssistantGrantEvidence("hubag1.test.test", "2099-01-01T00:00:00Z", "auto", ["auto"]),
            OpenCodeAssistantWebProfile.Disabled with { MailDraftIntent = true });

        Assert.Contains("## Новое письмо через HUB", runtime.InstructionsMarkdown);
        Assert.Contains("hub_office_action_mail_send_draft", runtime.InstructionsMarkdown);
        Assert.Contains("requires_attachment", runtime.InstructionsMarkdown);
        Assert.DoesNotContain("не вызывай инструмент черновика", runtime.InstructionsMarkdown);
        Assert.DoesNotContain("offer the message text instead", runtime.InstructionsMarkdown);
    }
}
