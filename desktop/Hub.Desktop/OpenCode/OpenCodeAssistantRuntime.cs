using System.Net;
using System.Text.Json;
using Hub.AgentIsolation;
using Hub.Desktop.Interop;

namespace Hub.Desktop.OpenCode;

public sealed class OpenCodeAssistantGrantHeaderSource : IOpenCodeInjectedHeaderSource
{
    private readonly object _sync = new();
    private string? _authorization;

    public OpenCodeAssistantGrantHeaderSource(string grant)
    {
        UpdateGrant(grant);
    }

    public void UpdateGrant(string grant)
    {
        if (string.IsNullOrWhiteSpace(grant) || grant.Length > 2048 || grant.Any(char.IsControl))
        {
            throw new ArgumentException("A bounded assistant grant is required.", nameof(grant));
        }

        lock (_sync)
        {
            _authorization = "Bearer " + grant;
        }
    }

    public IReadOnlyList<KeyValuePair<string, string>> GetHeaders()
    {
        lock (_sync)
        {
            return _authorization is null
                ? []
                : [new KeyValuePair<string, string>("authorization", _authorization)];
        }
    }
}

public sealed record OpenCodeAssistantRuntime(
    string ConfigJson,
    IOpenCodeEgressPolicy EgressPolicy,
    OpenCodeAssistantGrantHeaderSource HeaderSource,
    IReadOnlySet<string> ApprovedModels);

public static class OpenCodeAssistantRuntimeFactory
{
    private const string GatewayPath = "/api/v1/assistant/llm/v1/chat/completions";
    private const string GatewayBasePath = "/api/v1/assistant/llm/v1";

    public static OpenCodeAssistantRuntime Create(Uri trustedBaseUri, OpenCodeAssistantGrantEvidence grant)
    {
        ArgumentNullException.ThrowIfNull(trustedBaseUri);
        ArgumentNullException.ThrowIfNull(grant);
        if (!trustedBaseUri.IsAbsoluteUri
            || trustedBaseUri.Scheme is not ("http" or "https")
            || !string.IsNullOrEmpty(trustedBaseUri.UserInfo)
            || !string.IsNullOrEmpty(trustedBaseUri.Query)
            || !string.IsNullOrEmpty(trustedBaseUri.Fragment))
        {
            throw new ArgumentException("The trusted HUB base URI must be an absolute HTTP(S) origin/path without credentials, query or fragment.", nameof(trustedBaseUri));
        }

        var headerSource = new OpenCodeAssistantGrantHeaderSource(grant.Grant);
        var basePath = trustedBaseUri.AbsolutePath.TrimEnd('/');
        var gatewayPath = basePath + GatewayPath;
        var gatewayBaseUrl = trustedBaseUri.AbsoluteUri.TrimEnd('/') + GatewayBasePath;
        var egressRule = new OpenCodeEgressRule
        {
            Scheme = trustedBaseUri.Scheme,
            Host = trustedBaseUri.Host,
            Port = trustedBaseUri.Port,
            Methods = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "POST" },
            ExactPaths = new HashSet<string>(StringComparer.Ordinal) { gatewayPath },
            ExactQuery = string.Empty,
            AllowedRequestHeaders = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "content-type", "accept", "user-agent" },
            NetworkScope = OpenCodeEgressNetworkScope.PrivateNetworkAllowed,
            MaxRequestBodyBytes = 160_000,
            MaxResponseBodyBytes = 32L * 1024 * 1024,
            TotalTimeout = TimeSpan.FromMinutes(15),
            InjectedHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase),
            InjectedHeaderSource = headerSource,
        };

        var models = grant.ModelIds.ToDictionary(alias => alias, _ => new object(), StringComparer.Ordinal);
        var config = new
        {
            update = "disable",
            share = "disabled",
            automations = false,
            snapshots = false,
            plugins = Array.Empty<string>(),
            mcp = new { },
            model = "hub/" + grant.DefaultModel,
            default_agent = "build",
            experimental = new
            {
                subagent_depth = 0,
            },
            agents = new
            {
                build = new
                {
                    mode = "primary",
                    description = "HUB assistant. Uses only the broker-mediated corporate model and cannot access local tools.",
                },
                plan = new
                {
                    mode = "primary",
                    description = "HUB planning assistant. Uses only the broker-mediated corporate model and cannot edit files.",
                },
                general = new
                {
                    disabled = true,
                },
                explore = new
                {
                    disabled = true,
                },
            },
            providers = new
            {
                hub = new
                {
                    package = "@opencode/ai/providers/openai-compatible",
                    settings = new
                    {
                        baseURL = gatewayBaseUrl,
                        apiKey = "broker-injected",
                        headerTimeout = 30_000,
                        chunkTimeout = 120_000,
                    },
                    models,
                },
            },
            permissions = new object[]
            {
                new { action = "shell", resource = "*", effect = "deny" },
                new { action = "edit", resource = "*", effect = "deny" },
                new { action = "webfetch", resource = "*", effect = "deny" },
                new { action = "websearch", resource = "*", effect = "deny" },
                new { action = "external_directory", resource = "*", effect = "deny" },
                new { action = "subagent", resource = "*", effect = "deny" },
                new { action = "question", resource = "*", effect = "deny" },
            },
            policies = new object[]
            {
                new { action = "plugin.use", resource = "*", effect = "deny" },
                new { action = "mcp.use", resource = "*", effect = "deny" },
                new { action = "skill.use", resource = "*", effect = "deny" },
                new { action = "websearch.use", resource = "*", effect = "deny" },
                new { action = "integration.connect", resource = "*", effect = "deny" },
                new { action = "integration.use", resource = "*", effect = "deny" },
                new { action = "integration.use", resource = "hub", effect = "allow" },
                new { action = "provider.use", resource = "opencode", effect = "deny" },
                new { action = "provider.use", resource = "hub", effect = "allow" },
            },
        };
        var configJson = JsonSerializer.Serialize(config);
        if (System.Text.Encoding.UTF8.GetByteCount(configJson) > 64 * 1024)
        {
            throw new ArgumentException("The compiled OpenCode assistant configuration exceeds the shim limit.", nameof(grant));
        }

        return new OpenCodeAssistantRuntime(
            configJson,
            new ExactUriEgressPolicy([egressRule]),
            headerSource,
            new HashSet<string>(grant.ModelIds.Select(alias => "hub/" + alias), StringComparer.Ordinal));
    }

    private static bool IsLoopbackOrPrivateHost(Uri uri)
    {
        if (string.Equals(uri.Host, "localhost", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        if (!IPAddress.TryParse(uri.Host, out var address))
        {
            return false;
        }

        if (IPAddress.IsLoopback(address))
        {
            return true;
        }

        if (address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
        {
            var bytes = address.GetAddressBytes();
            return bytes[0] == 10
                || (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31)
                || (bytes[0] == 192 && bytes[1] == 168)
                || (bytes[0] == 169 && bytes[1] == 254);
        }

        if (address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6)
        {
            var bytes = address.GetAddressBytes();
            return (bytes[0] & 0xfe) == 0xfc
                || (bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80);
        }

        return false;
    }
}
