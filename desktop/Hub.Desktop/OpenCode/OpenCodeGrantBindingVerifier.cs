using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;

namespace Hub.Desktop.OpenCode;

internal static class OpenCodeGrantBindingVerifier
{
    private static readonly HttpClient Client = new(new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
    })
    {
        Timeout = TimeSpan.FromSeconds(5),
        MaxResponseContentBufferSize = 4096,
    };

    internal static async Task<bool> VerifyAsync(Uri baseUri, OpenCodeUserBinding binding, string grant,
        CancellationToken cancellationToken)
    {
        var endpoint = new Uri(baseUri.AbsoluteUri.TrimEnd('/') + "/api/v1/assistant/grant/binding");
        if (endpoint.Scheme != Uri.UriSchemeHttps && !(endpoint.Scheme == Uri.UriSchemeHttp && endpoint.IsLoopback))
        {
            return false;
        }

        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, endpoint);
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", grant);
            using var response = await Client.SendAsync(request, cancellationToken).ConfigureAwait(false);
            if (response.StatusCode != System.Net.HttpStatusCode.OK)
            {
                return false;
            }

            using var identity = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false));
            return PayloadMatchesBinding(identity.RootElement, binding);
        }
        catch (Exception exception) when (exception is HttpRequestException or OperationCanceledException or JsonException or FormatException)
        {
            return false;
        }
    }

    internal static bool PayloadMatchesBinding(JsonElement root, OpenCodeUserBinding binding)
    {
        if (root.ValueKind != JsonValueKind.Object
            || !root.TryGetProperty("user_id", out var userId)
            || userId.ValueKind != JsonValueKind.Number
            || !userId.TryGetInt64(out var subject)
            || subject != binding.HubUserId
            || !root.TryGetProperty("session_generation", out var generation)
            || generation.ValueKind != JsonValueKind.Number
            || !generation.TryGetInt64(out var serverGeneration)
            || serverGeneration <= 0
            || binding.SessionGeneration != serverGeneration)
        {
            return false;
        }

        var expectedBinding = FormattableString.Invariant($"u{binding.HubUserId}:g{serverGeneration}");
        return root.TryGetProperty("binding_id", out var issuedBinding)
            && issuedBinding.ValueKind == JsonValueKind.String
            && issuedBinding.ValueEquals(expectedBinding);
    }
}
