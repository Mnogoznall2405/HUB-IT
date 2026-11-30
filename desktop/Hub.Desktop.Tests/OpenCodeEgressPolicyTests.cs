using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeEgressPolicyTests
{
    [Fact]
    public async Task ExactRuleAllowsMethodUriAndAllowlistedHeaders()
    {
        var policy = new ExactUriEgressPolicy([Rule()]);
        var decision = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            new Uri("https://llm.example.test:443/v1/chat/completions"),
            [new KeyValuePair<string, string>("content-type", "application/json")]));

        Assert.True(decision.IsAllowed);
        Assert.NotNull(decision.Permit);
        Assert.Equal("host-credential", decision.Permit.InjectedHeaders["authorization"]);
    }

    [Theory]
    [InlineData("https://llm.example.test.:443/v1/chat/completions")]
    [InlineData("https://user@llm.example.test/v1/chat/completions")]
    [InlineData("https://llm.example.test/v1/chat/completions#fragment")]
    [InlineData("https://llm.example.test/v1/../v1/chat/completions")]
    [InlineData("https://llm.example.test/v1/%2e%2e/chat/completions")]
    [InlineData("http://llm.example.test/v1/chat/completions")]
    [InlineData("https://llm.example.test:444/v1/chat/completions")]
    [InlineData("https://other.example.test/v1/chat/completions")]
    [InlineData("https://llm.example.test/v1/chat/completions?x=1")]
    public async Task ExactRuleRejectsEquivalentOrUnauthorizedUriVariants(string url)
    {
        var policy = new ExactUriEgressPolicy([Rule()]);
        var decision = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            new Uri(url),
            [new KeyValuePair<string, string>("content-type", "application/json")]));

        Assert.False(decision.IsAllowed);
    }

    [Theory]
    [InlineData("authorization")]
    [InlineData("x-api-key")]
    [InlineData("cookie")]
    [InlineData("x-goog-api-key")]
    [InlineData("x-custom")]
    public async Task SandboxCredentialsAndUnknownHeadersAreRejected(string header)
    {
        var policy = new ExactUriEgressPolicy([Rule()]);
        var decision = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            new Uri("https://llm.example.test/v1/chat/completions"),
            [new KeyValuePair<string, string>(header, "secret")]));

        Assert.False(decision.IsAllowed);
        Assert.Equal("header-not-allowed", decision.DenyCode);
    }

    [Fact]
    public async Task MethodMustMatchExactlyAfterCanonicalUppercase()
    {
        var policy = new ExactUriEgressPolicy([Rule()]);
        var decision = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "GET",
            new Uri("https://llm.example.test/v1/chat/completions"),
            []));

        Assert.False(decision.IsAllowed);
    }

    [Fact]
    public async Task DynamicInjectedHeadersOverrideStaticValuesAndRefreshBetweenRequests()
    {
        var source = new TestInjectedHeaderSource("first-credential");
        var policy = new ExactUriEgressPolicy([Rule() with { InjectedHeaderSource = source }]);

        var first = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            new Uri("https://llm.example.test/v1/chat/completions"),
            [new KeyValuePair<string, string>("content-type", "application/json")]));
        source.Value = "second-credential";
        var second = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            new Uri("https://llm.example.test/v1/chat/completions"),
            [new KeyValuePair<string, string>("content-type", "application/json")]));

        Assert.True(first.IsAllowed);
        Assert.True(second.IsAllowed);
        Assert.Equal("first-credential", first.Permit!.InjectedHeaders["authorization"]);
        Assert.Equal("second-credential", second.Permit!.InjectedHeaders["authorization"]);
    }

    private static OpenCodeEgressRule Rule()
    {
        return new OpenCodeEgressRule
        {
            Scheme = "https",
            Host = "llm.example.test",
            Port = 443,
            Methods = new HashSet<string>(StringComparer.Ordinal) { "POST" },
            ExactPaths = new HashSet<string>(StringComparer.Ordinal) { "/v1/chat/completions" },
            ExactQuery = string.Empty,
            AllowedRequestHeaders = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "content-type", "accept" },
            NetworkScope = OpenCodeEgressNetworkScope.PublicInternetOnly,
            MaxRequestBodyBytes = 1024,
            MaxResponseBodyBytes = 4096,
            TotalTimeout = TimeSpan.FromMinutes(5),
            InjectedHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                ["authorization"] = "host-credential",
            },
        };
    }

    private sealed class TestInjectedHeaderSource(string value) : IOpenCodeInjectedHeaderSource
    {
        public string Value { get; set; } = value;

        public IReadOnlyList<KeyValuePair<string, string>> GetHeaders() =>
            [new KeyValuePair<string, string>("authorization", Value)];
    }
}
