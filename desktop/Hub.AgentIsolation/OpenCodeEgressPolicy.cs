namespace Hub.AgentIsolation;

public enum OpenCodeEgressNetworkScope
{
    PublicInternetOnly = 0,
    PrivateNetworkAllowed = 1,
}

public interface IOpenCodeInjectedHeaderSource
{
    IReadOnlyList<KeyValuePair<string, string>> GetHeaders();
}

public sealed record OpenCodeEgressRequestMetadata(
    string Method,
    Uri Url,
    IReadOnlyList<KeyValuePair<string, string>> Headers);

public sealed record OpenCodeEgressPermit
{
    public required long MaxRequestBodyBytes { get; init; }
    public required long MaxResponseBodyBytes { get; init; }
    public required TimeSpan TotalTimeout { get; init; }
    public required IReadOnlyDictionary<string, string> InjectedHeaders { get; init; }
    public required IReadOnlySet<string> AllowedRequestHeaders { get; init; }
    public required OpenCodeEgressNetworkScope NetworkScope { get; init; }
}

public sealed record OpenCodeEgressDecision
{
    public bool IsAllowed { get; init; }
    public string? DenyCode { get; init; }
    public OpenCodeEgressPermit? Permit { get; init; }

    public static OpenCodeEgressDecision Deny(string code)
    {
        return new OpenCodeEgressDecision { IsAllowed = false, DenyCode = code };
    }

    public static OpenCodeEgressDecision Allow(OpenCodeEgressPermit permit)
    {
        return new OpenCodeEgressDecision { IsAllowed = true, Permit = permit };
    }
}

public interface IOpenCodeEgressPolicy
{
    ValueTask<OpenCodeEgressDecision> EvaluateAsync(
        OpenCodeEgressRequestMetadata request,
        CancellationToken cancellationToken = default);
}

public sealed record OpenCodeEgressRule
{
    public required string Scheme { get; init; }
    public required string Host { get; init; }
    public required int Port { get; init; }
    public required IReadOnlySet<string> Methods { get; init; }
    public required IReadOnlySet<string> ExactPaths { get; init; }
    public string? ExactQuery { get; init; }
    public required IReadOnlySet<string> AllowedRequestHeaders { get; init; }
    public required OpenCodeEgressNetworkScope NetworkScope { get; init; }
    public required long MaxRequestBodyBytes { get; init; }
    public required long MaxResponseBodyBytes { get; init; }
    public required TimeSpan TotalTimeout { get; init; }
    public IReadOnlyDictionary<string, string>? InjectedHeaders { get; init; }
    public IOpenCodeInjectedHeaderSource? InjectedHeaderSource { get; init; }
}

/// <summary>
/// Default-deny exact-URI egress policy. Network credentials are injected only by the host permit,
/// never accepted from the sandboxed process.
/// </summary>
public sealed class ExactUriEgressPolicy : IOpenCodeEgressPolicy
{
    private static readonly HashSet<string> ForbiddenRequestHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "authorization",
        "cookie",
        "proxy-authorization",
        "host",
        "connection",
        "content-length",
        "transfer-encoding",
        "upgrade",
        "api-key",
        "te",
        "trailer",
        "keep-alive",
        "proxy-authenticate",
        "proxy-connection",
        "x-api-key",
        "openai-api-key",
        "anthropic-api-key",
        "x-goog-api-key",
    };

    private readonly IReadOnlyList<OpenCodeEgressRule> _rules;

    public ExactUriEgressPolicy(IEnumerable<OpenCodeEgressRule> rules)
    {
        _rules = rules.ToArray();
    }

    public ValueTask<OpenCodeEgressDecision> EvaluateAsync(
        OpenCodeEgressRequestMetadata request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        cancellationToken.ThrowIfCancellationRequested();
        if (!request.Url.IsAbsoluteUri)
        {
            return ValueTask.FromResult(OpenCodeEgressDecision.Deny("url-not-absolute"));
        }

        if (!string.IsNullOrEmpty(request.Url.UserInfo) || !string.IsNullOrEmpty(request.Url.Fragment))
        {
            return ValueTask.FromResult(OpenCodeEgressDecision.Deny("url-userinfo-or-fragment"));
        }

        if (request.Url.Host.EndsWith(".", StringComparison.Ordinal))
        {
            return ValueTask.FromResult(OpenCodeEgressDecision.Deny("url-host-trailing-dot"));
        }

        if (ContainsDangerousPathSyntax(request.Url.AbsolutePath) || ContainsDangerousPathSyntax(request.Url.OriginalString))
        {
            return ValueTask.FromResult(OpenCodeEgressDecision.Deny("url-path-syntax"));
        }

        var method = request.Method.ToUpperInvariant();
        foreach (var rule in _rules)
        {
            if (!string.Equals(request.Url.Scheme, rule.Scheme, StringComparison.OrdinalIgnoreCase)
                || !string.Equals(request.Url.Host, rule.Host, StringComparison.OrdinalIgnoreCase)
                || request.Url.Port != rule.Port
                || !rule.Methods.Contains(method)
                || !rule.ExactPaths.Contains(request.Url.AbsolutePath, StringComparer.Ordinal)
                || !string.Equals(request.Url.Query, rule.ExactQuery ?? string.Empty, StringComparison.Ordinal))
            {
                continue;
            }

            foreach (var header in request.Headers)
            {
                if (string.IsNullOrWhiteSpace(header.Key)
                    || header.Key.IndexOfAny(['\r', '\n', ':']) >= 0
                    || header.Value.IndexOfAny(['\r', '\n']) >= 0)
                {
                    return ValueTask.FromResult(OpenCodeEgressDecision.Deny("header-syntax"));
                }

                if (ForbiddenRequestHeaders.Contains(header.Key) || !rule.AllowedRequestHeaders.Contains(header.Key))
                {
                    return ValueTask.FromResult(OpenCodeEgressDecision.Deny("header-not-allowed"));
                }
            }

            var injectedHeaders = rule.InjectedHeaders is null
                ? new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                : new Dictionary<string, string>(rule.InjectedHeaders, StringComparer.OrdinalIgnoreCase);
            if (rule.InjectedHeaderSource is not null)
            {
                foreach (var header in rule.InjectedHeaderSource.GetHeaders())
                {
                    injectedHeaders[header.Key] = header.Value;
                }
            }

            var permit = new OpenCodeEgressPermit
            {
                MaxRequestBodyBytes = rule.MaxRequestBodyBytes,
                MaxResponseBodyBytes = rule.MaxResponseBodyBytes,
                TotalTimeout = rule.TotalTimeout,
                InjectedHeaders = injectedHeaders,
                AllowedRequestHeaders = new HashSet<string>(rule.AllowedRequestHeaders, StringComparer.OrdinalIgnoreCase),
                NetworkScope = rule.NetworkScope,
            };
            return ValueTask.FromResult(OpenCodeEgressDecision.Allow(permit));
        }

        return ValueTask.FromResult(OpenCodeEgressDecision.Deny("uri-not-allowed"));
    }

    private static bool ContainsDangerousPathSyntax(string path)
    {
        if (path.Contains("\\", StringComparison.Ordinal)
            || path.Contains("%2e", StringComparison.OrdinalIgnoreCase)
            || path.Contains("%2f", StringComparison.OrdinalIgnoreCase)
            || path.Contains("%5c", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return path.Split('/', StringSplitOptions.RemoveEmptyEntries).Contains("..", StringComparer.Ordinal);
    }
}
