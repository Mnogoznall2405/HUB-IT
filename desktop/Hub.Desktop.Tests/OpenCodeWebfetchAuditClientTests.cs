using System.Text.Json;
using Hub.Desktop.Interop;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeWebfetchAuditClientTests
{
    [Fact]
    public void TerminalDeliveryRemainsEnabledWhenReadableLoggingIsOff()
    {
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri("https://hub.example.test"),
            new OpenCodeAssistantGrantEvidence("hubag1.claims.signature", "2099-01-01T00:00:00Z", "auto", ["auto"]),
            new OpenCodeAssistantWebProfile(
                Enabled: true, WebsearchEnabled: false, WebfetchEnabled: true, AuditEnabled: false,
                Provider: "exa", SearchConfigured: false, TimeoutSeconds: 10, MaxResponseBytes: 64 * 1024,
                PerUserHourlyLimit: 1, BlockedHostSuffixes: []));

        Assert.NotNull(OpenCodeWebfetchAuditClient.Create(runtime));
    }

    [Theory]
    [InlineData("""{"operation_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","replayed":false}""", true)]
    [InlineData("""{"operation_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","replayed":true}""", false)]
    [InlineData("""{"operation_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}""", false)]
    [InlineData("""{"operation_id":7,"replayed":false}""", false)]
    public void OnlyFreshPreflightsCanAuthorizeEgress(string body, bool authorized)
    {
        using var document = JsonDocument.Parse(body);
        Assert.Equal(authorized, OpenCodeWebfetchAuditClient.ReadAuthorization(document.RootElement).IsAuthorized);
    }
}
