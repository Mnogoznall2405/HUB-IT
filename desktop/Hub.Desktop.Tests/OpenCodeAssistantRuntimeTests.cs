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
                "hubag1.claims.signature",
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
        Assert.Equal("Bearer hubag1.claims.signature", decision.Permit.InjectedHeaders["authorization"]);
    }
}
