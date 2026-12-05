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

    /// <summary>Host-only durable operation correlation. It is never forwarded as a network header.</summary>
    public string? WebOperationId { get; init; }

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

/// <summary>
/// Optional side-effecting authorization phase for an egress decision that has already passed
/// pure destination validation and any required user approval. Implementations must not perform
/// quota consumption, auditing, or remote authorization probes during EvaluateAsync.
/// </summary>
public interface IOpenCodeEgressExecutionAuthorization
{
    ValueTask<OpenCodeEgressDecision> AuthorizeExecutionAsync(
        OpenCodeEgressRequestMetadata request,
        OpenCodeEgressDecision decision,
        CancellationToken cancellationToken = default,
        string? webPermissionRequestId = null);
}

public sealed record OpenCodeWebfetchAuthorizationResult(
    bool IsAuthorized,
    string? OperationId = null,
    string? DenyCode = null);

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

    private static readonly IReadOnlySet<string> DefaultBlockedWebHostSuffixes = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "localhost",
        ".local",
        ".lan",
        ".internal",
        ".intranet",
        ".corp",
        ".home",
    };

    private static readonly IReadOnlySet<string> PublicWebRequestHeaders = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "accept",
        "accept-language",
        "user-agent",
    };

    private readonly IReadOnlyList<OpenCodeEgressRule> _rules;
    private readonly bool _allowPublicWebGet;
    private readonly IReadOnlySet<string> _blockedWebHostSuffixes;
    private readonly long _maxPublicWebResponseBytes;
    private readonly TimeSpan _publicWebTimeout;

    public ExactUriEgressPolicy(
        IEnumerable<OpenCodeEgressRule> rules,
        bool allowPublicWebGet = false,
        IEnumerable<string>? blockedWebHostSuffixes = null,
        long maxPublicWebResponseBytes = 1024 * 1024,
        TimeSpan? publicWebTimeout = null)
    {
        _rules = rules.ToArray();
        _allowPublicWebGet = allowPublicWebGet;
        _maxPublicWebResponseBytes = Math.Clamp(maxPublicWebResponseBytes, 64 * 1024, 1024 * 1024);
        _publicWebTimeout = publicWebTimeout is { } timeout
            ? TimeSpan.FromSeconds(Math.Clamp(timeout.TotalSeconds, 5, 60))
            : TimeSpan.FromSeconds(30);
        var suffixes = new HashSet<string>(DefaultBlockedWebHostSuffixes, StringComparer.OrdinalIgnoreCase);
        if (blockedWebHostSuffixes is not null)
        {
            foreach (var suffix in blockedWebHostSuffixes)
            {
                if (!string.IsNullOrWhiteSpace(suffix))
                {
                    suffixes.Add(suffix.Trim().Trim('.'));
                }
            }
        }

        _blockedWebHostSuffixes = suffixes;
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

        if (!_allowPublicWebGet)
        {
            return ValueTask.FromResult(OpenCodeEgressDecision.Deny("uri-not-allowed"));
        }

        return ValueTask.FromResult(EvaluatePublicWebGet(request, method, _blockedWebHostSuffixes));
    }

    private OpenCodeEgressDecision EvaluatePublicWebGet(
        OpenCodeEgressRequestMetadata request,
        string method,
        IReadOnlySet<string> blockedHostSuffixes)
    {
        if (!string.Equals(method, "GET", StringComparison.Ordinal))
        {
            return OpenCodeEgressDecision.Deny("web-method-not-allowed");
        }

        if (!string.Equals(request.Url.Scheme, "https", StringComparison.OrdinalIgnoreCase) || request.Url.Port != 443)
        {
            return OpenCodeEgressDecision.Deny("web-origin-not-allowed");
        }

        if (System.Net.IPAddress.TryParse(request.Url.Host, out _))
        {
            return OpenCodeEgressDecision.Deny("web-host-ip-literal");
        }

        var host = request.Url.Host;
        if (blockedHostSuffixes.Any(suffix =>
                string.Equals(host, suffix.TrimStart('.'), StringComparison.OrdinalIgnoreCase)
                || host.EndsWith(suffix.StartsWith('.') ? suffix : "." + suffix, StringComparison.OrdinalIgnoreCase)))
        {
            return OpenCodeEgressDecision.Deny("web-host-internal");
        }

        foreach (var header in request.Headers)
        {
            if (string.IsNullOrWhiteSpace(header.Key)
                || header.Key.IndexOfAny(['\r', '\n', ':']) >= 0
                || header.Value.IndexOfAny(['\r', '\n']) >= 0)
            {
                return OpenCodeEgressDecision.Deny("header-syntax");
            }

            if (ForbiddenRequestHeaders.Contains(header.Key) || !PublicWebRequestHeaders.Contains(header.Key))
            {
                return OpenCodeEgressDecision.Deny("header-not-allowed");
            }
        }

        if (ContainsSensitiveQueryMaterial(request.Url.PathAndQuery))
        {
            return OpenCodeEgressDecision.Deny("web-sensitive-query");
        }

        return OpenCodeEgressDecision.Allow(new OpenCodeEgressPermit
        {
            MaxRequestBodyBytes = 0,
            MaxResponseBodyBytes = _maxPublicWebResponseBytes,
            TotalTimeout = _publicWebTimeout,
            InjectedHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase),
            AllowedRequestHeaders = new HashSet<string>(PublicWebRequestHeaders, StringComparer.OrdinalIgnoreCase),
            NetworkScope = OpenCodeEgressNetworkScope.PublicInternetOnly,
        });
    }

    private static bool ContainsSensitiveQueryMaterial(string pathAndQuery)
    {
        var decoded = Uri.UnescapeDataString(pathAndQuery);
        const string sensitiveParameterPattern = @"(^|[?&;/])(api[-_]?key|key|token|access[-_]?token|client[-_]?secret|secret|password|passwd|authorization|auth|session[-_]?id|cookie)=";
        if (System.Text.RegularExpressions.Regex.IsMatch(decoded, sensitiveParameterPattern, System.Text.RegularExpressions.RegexOptions.IgnoreCase))
        {
            return true;
        }

        return decoded.Contains("eyJ", StringComparison.Ordinal) && decoded.Count(character => character == '.') >= 2
            || decoded.Contains("hubag1.", StringComparison.OrdinalIgnoreCase)
            || decoded.Contains("sk-", StringComparison.Ordinal)
            || decoded.Contains("ghp_", StringComparison.Ordinal)
            || decoded.Contains("xox", StringComparison.Ordinal)
            || decoded.Contains("AIza", StringComparison.Ordinal);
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
