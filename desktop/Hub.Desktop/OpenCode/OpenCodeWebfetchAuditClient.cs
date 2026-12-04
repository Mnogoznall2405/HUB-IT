using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;

namespace Hub.Desktop.OpenCode;

internal static class OpenCodeWebfetchAuditClient
{
    private static readonly HttpClient Client = new(new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
    })
    {
        Timeout = TimeSpan.FromSeconds(5),
        MaxResponseContentBufferSize = 16 * 1024,
    };

    internal static OpenCodeEgressAuditCallback? Create(OpenCodeAssistantRuntime? runtime)
    {
        if (runtime?.WebProfile is not { Enabled: true, WebfetchEnabled: true, AuditEnabled: true })
        {
            return null;
        }

        var endpoint = new Uri(runtime.TrustedBaseUri.AbsoluteUri.TrimEnd('/') + "/api/v1/assistant/webfetch/audit");
        return (auditEvent, cancellationToken) => SendAsync(endpoint, runtime.HeaderSource, auditEvent, cancellationToken);
    }

    internal static Func<CancellationToken, Task<bool>>? CreateAuthorizationCheck(OpenCodeAssistantRuntime? runtime)
    {
        if (runtime?.WebProfile is not { Enabled: true, WebfetchEnabled: true })
        {
            return null;
        }

        var endpoint = new Uri(runtime.TrustedBaseUri.AbsoluteUri.TrimEnd('/') + "/api/v1/assistant/webfetch/policy");
        return async cancellationToken =>
        {
            try
            {
                using var request = new HttpRequestMessage(HttpMethod.Post, endpoint);
                var authorization = runtime.HeaderSource.GetHeaders()
                    .FirstOrDefault(header => string.Equals(header.Key, "authorization", StringComparison.OrdinalIgnoreCase))
                    .Value;
                if (string.IsNullOrWhiteSpace(authorization))
                {
                    return false;
                }

                request.Headers.Authorization = AuthenticationHeaderValue.Parse(authorization);
                using var response = await Client.SendAsync(request, cancellationToken).ConfigureAwait(false);
                return response.IsSuccessStatusCode;
            }
            catch (Exception exception) when (exception is HttpRequestException or OperationCanceledException or FormatException)
            {
                return false;
            }
        };
    }

    private static async Task SendAsync(
        Uri endpoint,
        OpenCodeAssistantGrantHeaderSource headerSource,
        OpenCodeEgressAuditEvent auditEvent,
        CancellationToken cancellationToken)
    {
        var authorization = headerSource.GetHeaders()
            .FirstOrDefault(header => string.Equals(header.Key, "authorization", StringComparison.OrdinalIgnoreCase))
            .Value;
        if (string.IsNullOrWhiteSpace(authorization) || !authorization.StartsWith("Bearer ", StringComparison.Ordinal))
        {
            return;
        }

        var payload = new
        {
            host = auditEvent.Url.IdnHost,
            url_sha256 = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(auditEvent.Url.AbsoluteUri))).ToLowerInvariant(),
            outcome = auditEvent.Outcome,
            status = auditEvent.StatusCode,
            response_bytes = auditEvent.ResponseBytes,
            error_code = auditEvent.ErrorCode,
        };
        using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
        {
            Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json"),
        };
        request.Headers.Authorization = AuthenticationHeaderValue.Parse(authorization);
        using var response = await Client.SendAsync(request, cancellationToken).ConfigureAwait(false);
    }
}
