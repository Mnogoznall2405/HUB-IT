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

    [Fact]
    public async Task PublicWebGetRemainsDeniedUnlessExplicitlyEnabled()
    {
        var policy = new ExactUriEgressPolicy([]);
        var decision = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "GET",
            new Uri("https://learn.microsoft.com/dotnet/"),
            [new KeyValuePair<string, string>("accept", "text/html")]));

        Assert.False(decision.IsAllowed);
        Assert.Equal("uri-not-allowed", decision.DenyCode);
    }

    [Fact]
    public async Task EnabledPublicWebGetAllowsOrdinaryHttpsPageWithBoundedPermit()
    {
        var policy = new ExactUriEgressPolicy([], allowPublicWebGet: true);
        var decision = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "GET",
            new Uri("https://learn.microsoft.com/dotnet/?view=net-8.0"),
            [
                new KeyValuePair<string, string>("accept", "text/html"),
                new KeyValuePair<string, string>("accept-language", "en-US,en;q=0.9"),
                new KeyValuePair<string, string>("user-agent", "OpenCode-User/1.0"),
            ]));

        Assert.True(decision.IsAllowed);
        Assert.NotNull(decision.Permit);
        Assert.Equal(0, decision.Permit.MaxRequestBodyBytes);
        Assert.Equal(1024 * 1024, decision.Permit.MaxResponseBodyBytes);
        Assert.Equal(TimeSpan.FromSeconds(30), decision.Permit.TotalTimeout);
        Assert.Equal(OpenCodeEgressNetworkScope.PublicInternetOnly, decision.Permit.NetworkScope);
        Assert.Empty(decision.Permit.InjectedHeaders);
    }

    [Theory]
    [InlineData("POST", "https://example.com/docs", "web-method-not-allowed")]
    [InlineData("GET", "http://example.com/docs", "web-origin-not-allowed")]
    [InlineData("GET", "https://example.com:444/docs", "web-origin-not-allowed")]
    [InlineData("GET", "https://8.8.8.8/docs", "web-host-ip-literal")]
    [InlineData("GET", "https://localhost/docs", "web-host-internal")]
    [InlineData("GET", "https://printer.corp/docs", "web-host-internal")]
    [InlineData("GET", "https://nas.internal/docs", "web-host-internal")]
    public async Task EnabledPublicWebGetRejectsUnsafeOrigins(string method, string url, string expectedCode)
    {
        var policy = new ExactUriEgressPolicy([], allowPublicWebGet: true);
        var decision = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            method,
            new Uri(url),
            [new KeyValuePair<string, string>("accept", "text/html")]));

        Assert.False(decision.IsAllowed);
        Assert.Equal(expectedCode, decision.DenyCode);
    }

    [Theory]
    [InlineData("authorization")]
    [InlineData("cookie")]
    [InlineData("x-api-key")]
    [InlineData("referer")]
    public async Task EnabledPublicWebGetRejectsCredentialsAndNonAllowlistedHeaders(string header)
    {
        var policy = new ExactUriEgressPolicy([], allowPublicWebGet: true);
        var decision = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "GET",
            new Uri("https://example.com/docs"),
            [new KeyValuePair<string, string>(header, "value")]));

        Assert.False(decision.IsAllowed);
        Assert.Equal("header-not-allowed", decision.DenyCode);
    }

    [Theory]
    [InlineData("https://example.com/search?api_key=secret")]
    [InlineData("https://example.com/search?token=secret")]
    [InlineData("https://example.com/search?password=secret")]
    [InlineData("https://example.com/search?q=sk-testsecret")]
    [InlineData("https://example.com/search?q=eyJabc.def.ghi")]
    public async Task EnabledPublicWebGetRejectsSecretLikeQueryMaterial(string url)
    {
        var policy = new ExactUriEgressPolicy([], allowPublicWebGet: true);
        var decision = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "GET",
            new Uri(url),
            [new KeyValuePair<string, string>("accept", "text/html")]));

        Assert.False(decision.IsAllowed);
        Assert.Equal("web-sensitive-query", decision.DenyCode);
    }

    [Fact]
    public async Task EnabledPublicWebGetUsesAdditionalCorporateSuffixes()
    {
        var policy = new ExactUriEgressPolicy(
            [],
            allowPublicWebGet: true,
            blockedWebHostSuffixes: [".example-corp.test"]);
        var decision = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "GET",
            new Uri("https://portal.example-corp.test/docs"),
            [new KeyValuePair<string, string>("accept", "text/html")]));

        Assert.False(decision.IsAllowed);
        Assert.Equal("web-host-internal", decision.DenyCode);

        var builtinDecision = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "GET",
            new Uri("https://printer.corp/docs"),
            [new KeyValuePair<string, string>("accept", "text/html")]));
        Assert.False(builtinDecision.IsAllowed);
        Assert.Equal("web-host-internal", builtinDecision.DenyCode);
    }

    [Fact]
    public async Task PublicWebGetUsesServerAuthorizationAndDoesNotCallItForNonWebEgress()
    {
        var userId = 900_000L + Random.Shared.Next(1, 50_000);
        var authorizationCalls = new List<string?>();
        var policy = new OpenCodeWebfetchRateLimitPolicy(
            new ExactUriEgressPolicy([], allowPublicWebGet: true),
            userId,
            perUserHourlyLimit: 2,
            (_, permissionRequestId, _) =>
            {
                authorizationCalls.Add(permissionRequestId);
                return Task.FromResult(authorizationCalls.Count <= 2
                    ? new OpenCodeWebfetchAuthorizationResult(true, new string((char)('a' + authorizationCalls.Count - 1), 32))
                    : new OpenCodeWebfetchAuthorizationResult(false, DenyCode: "web-rate-limit"));
            });

        for (var index = 0; index < 2; index++)
        {
            var request = new OpenCodeEgressRequestMetadata(
                "GET",
                new Uri($"https://example.com/{index}"),
                [new KeyValuePair<string, string>("accept", "text/html")]);
            var permissionId = $"per_{index:D2}" + new string('x', 24);
            var allowed = await policy.AuthorizeExecutionAsync(
                request,
                await policy.EvaluateAsync(request),
                CancellationToken.None,
                permissionId);
            Assert.True(allowed.IsAllowed);
            Assert.Equal(new string((char)('a' + index), 32), allowed.WebOperationId);
        }

        var overLimitRequest = new OpenCodeEgressRequestMetadata(
            "GET",
            new Uri("https://example.com/over-limit"),
            [new KeyValuePair<string, string>("accept", "text/html")]);
        var denied = await policy.AuthorizeExecutionAsync(
            overLimitRequest,
            await policy.EvaluateAsync(overLimitRequest),
            CancellationToken.None,
            "per_03" + new string('x', 24));
        Assert.False(denied.IsAllowed);
        Assert.Equal("web-rate-limit", denied.DenyCode);
        Assert.Equal(3, authorizationCalls.Count);

        var nonWeb = await policy.EvaluateAsync(new OpenCodeEgressRequestMetadata(
            "POST",
            new Uri("https://example.com/not-public-get"),
            []));
        Assert.False(nonWeb.IsAllowed);
        Assert.Equal(3, authorizationCalls.Count);
    }

    [Fact]
    public async Task PublicWebGetIsDeniedBeforeQuotaWhenServerAuthorizationIsUnavailable()
    {
        var userId = 950_000L + Random.Shared.Next(1, 20_000);
        var policy = new OpenCodeWebfetchRateLimitPolicy(
            new ExactUriEgressPolicy([], allowPublicWebGet: true),
            userId,
            perUserHourlyLimit: 1,
            (_, _, _) => Task.FromResult(new OpenCodeWebfetchAuthorizationResult(false, DenyCode: "web-permission-unavailable")));

        for (var index = 0; index < 2; index++)
        {
            var request = new OpenCodeEgressRequestMetadata(
                "GET",
                new Uri("https://example.com/document"),
                [new KeyValuePair<string, string>("accept", "text/html")]);
            var evaluated = await policy.EvaluateAsync(request);
            Assert.True(evaluated.IsAllowed);
            var decision = await policy.AuthorizeExecutionAsync(request, evaluated, CancellationToken.None);
            Assert.False(decision.IsAllowed);
            Assert.Equal("web-permission-unavailable", decision.DenyCode);
        }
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
