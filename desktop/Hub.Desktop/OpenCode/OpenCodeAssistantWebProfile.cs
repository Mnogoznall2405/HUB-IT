using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;

namespace Hub.Desktop.OpenCode;

public sealed record OpenCodeAssistantWebProfile(
    bool Enabled,
    bool WebsearchEnabled,
    bool WebfetchEnabled,
    bool AuditEnabled,
    string Provider,
    bool SearchConfigured,
    int TimeoutSeconds,
    long MaxResponseBytes,
    int PerUserHourlyLimit,
    IReadOnlyList<string> BlockedHostSuffixes)
{
    /// <summary>Server-advertised host-only one-input mail intent capability; absent/off by default.</summary>
    public bool MailDraftIntent { get; init; }

    /// <summary>Server-delivered corporate instructions document; when present it replaces the
    /// compiled fallback so behavioral iteration is a backend deploy. Bounded at parse time;
    /// absent/null for old servers or transport failures.</summary>
    public string? InstructionsMarkdown { get; init; }

    public static OpenCodeAssistantWebProfile Disabled { get; } = new(
        false,
        false,
        false,
        false,
        "exa",
        false,
        25,
        256 * 1024,
        30,
        []);
}

internal static class OpenCodeAssistantProfileClient
{
    private static readonly HttpClient Client = new(new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
    })
    {
        Timeout = TimeSpan.FromSeconds(5),
        MaxResponseContentBufferSize = 64 * 1024,
    };

    internal static async Task<OpenCodeAssistantWebProfile> GetWebProfileAsync(
        Uri baseUri,
        string grant,
        CancellationToken cancellationToken)
    {
        var endpoint = new Uri(baseUri.AbsoluteUri.TrimEnd('/') + "/api/v1/assistant/grant/profile");
        if (endpoint.Scheme != Uri.UriSchemeHttps && !(endpoint.Scheme == Uri.UriSchemeHttp && endpoint.IsLoopback))
        {
            return OpenCodeAssistantWebProfile.Disabled;
        }

        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, endpoint);
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", grant);
            using var response = await Client.SendAsync(request, cancellationToken).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                return OpenCodeAssistantWebProfile.Disabled;
            }

            using var document = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false));
            if (!document.RootElement.TryGetProperty("web", out var web) || web.ValueKind != JsonValueKind.Object)
            {
                return OpenCodeAssistantWebProfile.Disabled;
            }

            return Parse(web) with
            {
                MailDraftIntent = document.RootElement.TryGetProperty("mail_draft_intent", out var mailDraftIntent)
                    && mailDraftIntent.ValueKind == JsonValueKind.True,
                InstructionsMarkdown = TryParseInstructions(document.RootElement),
            };
        }
        catch (Exception exception) when (exception is HttpRequestException or OperationCanceledException or JsonException or FormatException)
        {
            return OpenCodeAssistantWebProfile.Disabled;
        }
    }

    private const int MaxInstructionsChars = 48 * 1024;

    private static string? TryParseInstructions(JsonElement root)
    {
        if (!root.TryGetProperty("instructions", out var instructions) || instructions.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        if (!instructions.TryGetProperty("markdown", out var markdown) || markdown.ValueKind != JsonValueKind.String)
        {
            return null;
        }

        var text = markdown.GetString();
        if (string.IsNullOrWhiteSpace(text) || text.Length > MaxInstructionsChars)
        {
            return null;
        }

        return text;
    }

    private static OpenCodeAssistantWebProfile Parse(JsonElement web)
    {
        if (!TryBoolean(web, "enabled", out var enabled)
            || !TryBoolean(web, "websearch_enabled", out var websearchEnabled)
            || !TryBoolean(web, "webfetch_enabled", out var webfetchEnabled)
            || !TryBoolean(web, "audit_enabled", out var auditEnabled)
            || !TryBoolean(web, "search_configured", out var searchConfigured)
            || !web.TryGetProperty("provider", out var providerElement)
            || providerElement.ValueKind != JsonValueKind.String
            || !web.TryGetProperty("timeout_seconds", out var timeoutElement)
            || timeoutElement.ValueKind != JsonValueKind.Number
            || !timeoutElement.TryGetInt32(out var timeoutSeconds)
            || !web.TryGetProperty("max_response_bytes", out var maxResponseElement)
            || maxResponseElement.ValueKind != JsonValueKind.Number
            || !maxResponseElement.TryGetInt64(out var maxResponseBytes)
            || !web.TryGetProperty("per_user_hourly_limit", out var rateLimitElement)
            || rateLimitElement.ValueKind != JsonValueKind.Number
            || !rateLimitElement.TryGetInt32(out var perUserHourlyLimit))
        {
            return OpenCodeAssistantWebProfile.Disabled;
        }

        var suffixes = new List<string>();
        if (!web.TryGetProperty("blocked_host_suffixes", out var suffixElements) || suffixElements.ValueKind != JsonValueKind.Array)
        {
            return OpenCodeAssistantWebProfile.Disabled;
        }

        foreach (var item in suffixElements.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String)
            {
                return OpenCodeAssistantWebProfile.Disabled;
            }

            var suffix = item.GetString()?.Trim().Trim('.').ToLowerInvariant() ?? string.Empty;
            if (suffix.Length == 0 || suffix.Length > 200 || suffix.Any(char.IsControl))
            {
                return OpenCodeAssistantWebProfile.Disabled;
            }

            suffixes.Add(suffix);
        }

        var provider = providerElement.GetString() ?? string.Empty;
        if (provider != "exa"
            || timeoutSeconds is < 5 or > 60
            || maxResponseBytes is < 64 * 1024 or > 1024 * 1024
            || perUserHourlyLimit is < 1 or > 500)
        {
            return OpenCodeAssistantWebProfile.Disabled;
        }

        return new OpenCodeAssistantWebProfile(
            enabled,
            websearchEnabled,
            webfetchEnabled,
            auditEnabled,
            provider,
            searchConfigured,
            timeoutSeconds,
            maxResponseBytes,
            perUserHourlyLimit,
            suffixes);
    }

    private static bool TryBoolean(JsonElement element, string name, out bool value)
    {
        value = false;
        if (!element.TryGetProperty(name, out var property) || property.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            return false;
        }

        value = property.GetBoolean();
        return true;
    }
}
