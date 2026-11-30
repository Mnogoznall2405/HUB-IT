using System.Net;
using System.Net.Sockets;

namespace Hub.AgentIsolation;

/// <summary>
/// Marker contract for host-controlled egress transports. Implementations must never follow redirects
/// implicitly and must enforce the per-request network scope set by the egress executor.
/// </summary>
internal interface IOpenCodeControlledEgressTransport
{
}

/// <summary>
/// Non-redirecting egress transport with resolution-to-connect IP pinning. DNS results are filtered by the
/// request permit scope and the socket connects only to the validated addresses.
/// </summary>
public sealed class OpenCodeEgressHttpMessageHandler : DelegatingHandler, IOpenCodeControlledEgressTransport
{
    private static readonly HttpRequestOptionsKey<OpenCodeEgressNetworkScope> NetworkScopeKey = new("Hub.AgentIsolation.OpenCodeEgressNetworkScope");

    public OpenCodeEgressHttpMessageHandler()
        : base(CreateInnerHandler())
    {
    }

    internal static void SetNetworkScope(HttpRequestMessage request, OpenCodeEgressNetworkScope scope)
    {
        request.Options.Set(NetworkScopeKey, scope);
    }

    internal static bool IsIPAddressPermitted(IPAddress address, OpenCodeEgressNetworkScope scope)
    {
        if (address.IsIPv4MappedToIPv6)
        {
            address = address.MapToIPv4();
        }

        if (IsMulticastOrUnspecified(address))
        {
            return false;
        }

        if (scope == OpenCodeEgressNetworkScope.PrivateNetworkAllowed)
        {
            return true;
        }

        return IsGloballyRoutable(address);
    }

    private static SocketsHttpHandler CreateInnerHandler()
    {
        return new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            AutomaticDecompression = DecompressionMethods.None,
            UseProxy = false,
            PooledConnectionLifetime = TimeSpan.Zero,
            PooledConnectionIdleTimeout = TimeSpan.Zero,
            ConnectCallback = ConnectWithValidatedScopeAsync,
        };
    }

    private static async ValueTask<Stream> ConnectWithValidatedScopeAsync(
        SocketsHttpConnectionContext context,
        CancellationToken cancellationToken)
    {
        var scope = OpenCodeEgressNetworkScope.PublicInternetOnly;
        if (context.InitialRequestMessage.Options.TryGetValue(NetworkScopeKey, out var configuredScope) && Enum.IsDefined(configuredScope))
        {
            scope = configuredScope;
        }

        IPAddress[] addresses;
        if (IPAddress.TryParse(context.DnsEndPoint.Host, out var literalAddress))
        {
            addresses = [literalAddress];
        }
        else
        {
            addresses = await Dns.GetHostAddressesAsync(context.DnsEndPoint.Host, cancellationToken).ConfigureAwait(false);
        }

        var permitted = addresses.Where(address => IsIPAddressPermitted(address, scope)).ToArray();
        if (permitted.Length == 0)
        {
            throw new OpenCodeEgressNetworkScopeException("No resolved egress address is permitted by the request network scope.");
        }

        Exception? lastFailure = null;
        foreach (var address in permitted)
        {
            var socket = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp)
            {
                NoDelay = true,
            };
            try
            {
                await socket.ConnectAsync(new IPEndPoint(address, context.DnsEndPoint.Port), cancellationToken).ConfigureAwait(false);
                return new NetworkStream(socket, ownsSocket: true);
            }
            catch (Exception exception) when (exception is SocketException or OperationCanceledException or ObjectDisposedException)
            {
                lastFailure = exception;
                socket.Dispose();
                if (exception is OperationCanceledException && cancellationToken.IsCancellationRequested)
                {
                    throw;
                }
            }
        }

        throw new SocketException((int)SocketError.ConnectionRefused, lastFailure?.Message ?? "No permitted egress address could be reached.");
    }

    private static bool IsMulticastOrUnspecified(IPAddress address)
    {
        if (address.AddressFamily == AddressFamily.InterNetwork)
        {
            var bytes = address.GetAddressBytes();
            return bytes[0] >= 224 || address.Equals(IPAddress.Any);
        }

        return address.Equals(IPAddress.IPv6Any) || address.GetAddressBytes()[0] == 0xff;
    }

    private static bool IsGloballyRoutable(IPAddress address)
    {
        if (IPAddress.IsLoopback(address))
        {
            return false;
        }

        if (address.AddressFamily == AddressFamily.InterNetwork)
        {
            var ipv4 = address.GetAddressBytes();
            var first = ipv4[0];
            var second = ipv4[1];
            if (first is 0 or 10 or 127
                || (first == 100 && second is >= 64 and <= 127)
                || (first == 169 && second == 254)
                || (first == 172 && second is >= 16 and <= 31)
                || (first == 192 && second == 168)
                || (first == 198 && second is 18 or 19)
                || first >= 224)
            {
                return false;
            }

            if ((first == 192 && second == 0)
                || (first == 198 && second == 51 && ipv4[2] == 100)
                || (first == 203 && second == 0 && ipv4[2] == 113))
            {
                return false;
            }

            return true;
        }

        if (address.AddressFamily != AddressFamily.InterNetworkV6
            || address.IsIPv6LinkLocal
            || address.IsIPv6SiteLocal
            || address.IsIPv6Multicast
            || address.Equals(IPAddress.IPv6Loopback)
            || address.Equals(IPAddress.IPv6Any))
        {
            return false;
        }

        var ipv6 = address.GetAddressBytes();
        if ((ipv6[0] & 0xfe) == 0xfc)
        {
            return false;
        }

        if (ipv6[0] == 0x20 && ipv6[1] == 0x01 && ipv6[2] == 0x0d && ipv6[3] == 0xb8)
        {
            return false;
        }

        return true;
    }

    private sealed class OpenCodeEgressNetworkScopeException : Exception
    {
        public OpenCodeEgressNetworkScopeException(string message)
            : base(message)
        {
        }
    }
}
