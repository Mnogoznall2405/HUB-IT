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
        if (runtime?.WebProfile is not { Enabled: true, WebfetchEnabled: true })
        {
            return null;
        }

        var endpoint = new Uri(runtime.TrustedBaseUri.AbsoluteUri.TrimEnd('/') + "/api/v1/assistant/webfetch/audit");
        return (auditEvent, cancellationToken) => SendOutcomeWithRetryAsync(endpoint, runtime.HeaderSource, auditEvent, cancellationToken);
    }

    internal static Func<OpenCodeEgressRequestMetadata, string?, CancellationToken, Task<OpenCodeWebfetchAuthorizationResult>>? CreateAuthorizationCheck(OpenCodeAssistantRuntime? runtime)
    {
        if (runtime?.WebProfile is not { Enabled: true, WebfetchEnabled: true })
        {
            return null;
        }

        var endpoint = new Uri(runtime.TrustedBaseUri.AbsoluteUri.TrimEnd('/') + "/api/v1/assistant/webfetch/policy");
        return async (metadata, permissionRequestId, cancellationToken) =>
        {
            try
            {
                var authorization = GetAuthorizationHeader(runtime.HeaderSource);
                if (string.IsNullOrWhiteSpace(authorization)
                    || string.IsNullOrWhiteSpace(permissionRequestId)
                    || metadata.Url.Scheme != Uri.UriSchemeHttps)
                {
                    return new OpenCodeWebfetchAuthorizationResult(false, DenyCode: "web-permission-unavailable");
                }

                var canonicalUrl = metadata.Url.AbsoluteUri;
                var payload = new
                {
                    idempotency_key = permissionRequestId,
                    host = metadata.Url.IdnHost,
                    url_sha256 = Sha256Hex(canonicalUrl),
                    target_chars = canonicalUrl.Length,
                };
                using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
                {
                    Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json"),
                };
                request.Headers.Authorization = AuthenticationHeaderValue.Parse(authorization);
                using var response = await Client.SendAsync(request, cancellationToken).ConfigureAwait(false);
                if ((int)response.StatusCode == 429)
                {
                    return new OpenCodeWebfetchAuthorizationResult(false, DenyCode: "web-rate-limit");
                }
                if (!response.IsSuccessStatusCode)
                {
                    return new OpenCodeWebfetchAuthorizationResult(false, DenyCode: "web-permission-unavailable");
                }

                using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false));
                return ReadAuthorization(document.RootElement);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception exception) when (exception is HttpRequestException or FormatException or JsonException)
            {
                return new OpenCodeWebfetchAuthorizationResult(false, DenyCode: "web-permission-unavailable");
            }
        };
    }

    internal static OpenCodeWebfetchAuthorizationResult ReadAuthorization(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object
            || !body.TryGetProperty("replayed", out var replayed) || replayed.ValueKind != JsonValueKind.False
            || !body.TryGetProperty("operation_id", out var operation) || operation.ValueKind != JsonValueKind.String
            || string.IsNullOrWhiteSpace(operation.GetString()))
        {
            return new OpenCodeWebfetchAuthorizationResult(false, DenyCode: "web-operation-invalid");
        }

        return new OpenCodeWebfetchAuthorizationResult(true, operation.GetString());
    }

    private static async Task SendOutcomeWithRetryAsync(
        Uri endpoint,
        OpenCodeAssistantGrantHeaderSource headerSource,
        OpenCodeEgressAuditEvent auditEvent,
        CancellationToken cancellationToken)
    {
        for (var attempt = 0; attempt < 2; attempt++)
        {
            if (await TrySendOutcomeAsync(endpoint, headerSource, auditEvent, cancellationToken).ConfigureAwait(false))
            {
                return;
            }
            if (attempt == 0)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(250), cancellationToken).ConfigureAwait(false);
            }
        }
    }

    private static async Task<bool> TrySendOutcomeAsync(
        Uri endpoint,
        OpenCodeAssistantGrantHeaderSource headerSource,
        OpenCodeEgressAuditEvent auditEvent,
        CancellationToken cancellationToken)
    {
        var authorization = GetAuthorizationHeader(headerSource);
        if (string.IsNullOrWhiteSpace(authorization) || string.IsNullOrWhiteSpace(auditEvent.OperationId))
        {
            return false;
        }

        var payload = new
        {
            operation_id = auditEvent.OperationId,
            host = auditEvent.Url.IdnHost,
            url_sha256 = Sha256Hex(auditEvent.Url.AbsoluteUri),
            outcome = auditEvent.Outcome,
            status = auditEvent.StatusCode,
            response_bytes = auditEvent.ResponseBytes,
            error_code = auditEvent.ErrorCode,
        };
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
            {
                Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json"),
            };
            request.Headers.Authorization = AuthenticationHeaderValue.Parse(authorization);
            using var response = await Client.SendAsync(request, cancellationToken).ConfigureAwait(false);
            return response.IsSuccessStatusCode;
        }
        catch (Exception exception) when (exception is HttpRequestException or FormatException)
        {
            return false;
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return false;
        }
    }

    private static string? GetAuthorizationHeader(OpenCodeAssistantGrantHeaderSource headerSource) =>
        headerSource.GetHeaders()
            .FirstOrDefault(header => string.Equals(header.Key, "authorization", StringComparison.OrdinalIgnoreCase))
            .Value;

    private static string Sha256Hex(string value) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value))).ToLowerInvariant();
}
