using System.Net;
using System.Net.WebSockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Hub.Agent.Core.Configuration;
using Hub.Agent.Core.Diagnostics;

namespace Hub.Agent.Core.Runtime;

internal sealed class InventoryWake(string? caBundle = null)
{
    private readonly Channel<bool> _hints = Channel.CreateBounded<bool>(new BoundedChannelOptions(1)
    {
        SingleReader = true,
        FullMode = BoundedChannelFullMode.DropWrite,
    });
    private long _next;
    private static readonly string? PilotPin = typeof(InventoryWake).Assembly
        .GetCustomAttributes<AssemblyMetadataAttribute>()
        .SingleOrDefault(entry => entry.Key == "InventoryWakePilotSha256")?.Value;
    private int _connected;

    internal void Observe(JsonObject report)
    {
        if (report["agent_runtime"] is JsonObject runtime)
        {
            runtime["inventory_ws_connected"] = Volatile.Read(ref _connected) != 0;
            runtime["inventory_ws_sampled_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        }
    }

    internal static Uri? PilotEndpoint(AgentConfig config, JsonObject report) => PilotEndpoint(config, report, PilotPin);

    internal static Uri? PilotEndpoint(AgentConfig config, JsonObject report, string? pin)
    {
        if (!config.AllowPilotWake || config.RefreshSocketEnabled || !config.PersistState || config.CaBundle is not null
            || config.ServerUrl != AgentConfig.DefaultServerUrl || pin?.Length != 64
            || report["agent_runtime"] is not JsonObject runtime
            || runtime["inventory_agent_id"]?.ToString() is not { Length: 32 } id
            || !Guid.TryParseExact(id, "N", out var guid) || guid.ToString("N") != id
            || id[12] != '4' || !"89ab".Contains(id[16])
            || runtime["inventory_hardware_hash"]?.ToString() is not { Length: 64 } hardware
            || !hardware.All(Uri.IsHexDigit))
        {
            return null;
        }
        var digest = Convert.ToHexString(SHA256.HashData(Encoding.ASCII.GetBytes(id)));
        return digest.Equals(pin, StringComparison.OrdinalIgnoreCase)
            ? Endpoint(config with { RefreshSocketEnabled = true }) : null;
    }

    internal static Uri? Endpoint(AgentConfig config)
    {
        if (!config.RefreshSocketEnabled || !config.PersistState || (config.CaBundle is not null && !File.Exists(config.CaBundle))
            || !Uri.TryCreate(config.ServerUrl, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps
            || uri.UserInfo.Length != 0 || uri.Query.Length != 0 || uri.Fragment.Length != 0
            || uri.AbsolutePath != "/api/v1/inventory")
        {
            return null;
        }
        return new UriBuilder(uri) { Scheme = "wss", Port = uri.Port }.Uri;
    }

    internal bool Signal(ReadOnlySpan<byte> message, long now)
    {
        if (message.SequenceEqual("inventory.keepalive"u8))
        {
            return true;
        }
        if (!message.SequenceEqual("inventory.refresh"u8))
        {
            return false;
        }
        if (now >= _next)
        {
            _next = now + 10000;
            _hints.Writer.TryWrite(true);
        }
        return true;
    }

    internal async Task DelayAsync(TimeSpan delay, CancellationToken token)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(delay);
        try
        {
            await _hints.Reader.ReadAsync(deadline.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
        }
    }

    internal Task RunAsync(Uri endpoint, JsonObject report, Func<string> key, AgentLog log, CancellationToken token)
    {
        var runtime = report["agent_runtime"];
        var id = runtime?["inventory_agent_id"]?.ToString();
        var hardware = runtime?["inventory_hardware_hash"]?.ToString();
        var name = report["hostname"]?.ToString();
        var mac = report["mac_address"]?.ToString();
        if (id?.Length != 32 || hardware?.Length != 64 || string.IsNullOrEmpty(name) || string.IsNullOrEmpty(mac))
        {
            return Task.CompletedTask;
        }
        return ListenAsync(endpoint, id, hardware, name, mac, key, log, token);
    }

    private async Task ListenAsync(
        Uri endpoint,
        string id,
        string hardware,
        string name,
        string mac,
        Func<string> key,
        AgentLog log,
        CancellationToken token)
    {
        var backoff = 5;
        while (!token.IsCancellationRequested)
        {
            try
            {
                using var ws = new ClientWebSocket();
                using var root = caBundle is null ? null : new X509Certificate2(caBundle);
                using var handler = new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false };
                if (root is not null)
                {
                    // Limit trust to this connection. SslStream still checks the server name.
                    handler.SslOptions.CertificateChainPolicy = new X509ChainPolicy
                    {
                        TrustMode = X509ChainTrustMode.CustomRootTrust,
                        CustomTrustStore = { root },
                        DisableCertificateDownloads = true,
                        RevocationMode = handler.SslOptions.CertificateRevocationCheckMode,
                    };
                }
                using var http = new HttpMessageInvoker(handler, disposeHandler: false);
                var currentKey = key();
                if (string.IsNullOrEmpty(currentKey))
                {
                    return;
                }
                ws.Options.SetRequestHeader("X-API-Key", currentKey);
                ws.Options.SetRequestHeader("X-Inventory-Id", id);
                ws.Options.SetRequestHeader("X-Inventory-Hardware", hardware);
                ws.Options.SetRequestHeader("X-Inventory-Host", name);
                ws.Options.SetRequestHeader("X-Inventory-Mac", mac);
                ws.Options.HttpVersion = HttpVersion.Version11;
                ws.Options.HttpVersionPolicy = HttpVersionPolicy.RequestVersionExact;
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
                timeout.CancelAfter(TimeSpan.FromSeconds(10));
                await ws.ConnectAsync(endpoint, http, timeout.Token).ConfigureAwait(false);
                Volatile.Write(ref _connected, 1);
                var buffer = new byte[64];
                while (ws.State == WebSocketState.Open)
                {
                    timeout.CancelAfter(TimeSpan.FromSeconds(75));
                    var part = await ws.ReceiveAsync(buffer.AsMemory(), timeout.Token).ConfigureAwait(false);
                    if (currentKey != key() || part.MessageType != WebSocketMessageType.Text || !part.EndOfMessage
                        || !Signal(buffer.AsSpan(0, part.Count), Environment.TickCount64))
                    {
                        break;
                    }
                    backoff = 5;
                }
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                log.Warn($"Inventory notifications unavailable ({ex.GetType().Name}); heartbeat remains active");
            }
            finally
            {
                Volatile.Write(ref _connected, 0);
            }
            await Task.Delay(TimeSpan.FromSeconds(backoff + Random.Shared.Next(0, 5)), token).ConfigureAwait(false);
            backoff = Math.Min(120, backoff * 2);
        }
    }
}
