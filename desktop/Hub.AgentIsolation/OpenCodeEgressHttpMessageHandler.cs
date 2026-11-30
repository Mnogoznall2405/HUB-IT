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
public sealed class OpenCodeEgressHttpMessageHandler : HttpMessageHandler, IOpenCodeControlledEgressTransport
{
    private static readonly HttpRequestOptionsKey<OpenCodeEgressNetworkScope> NetworkScopeKey = new("Hub.AgentIsolation.OpenCodeEgressNetworkScope");
    private readonly HttpMessageInvoker _publicInternetInvoker;
    private readonly HttpMessageInvoker _privateNetworkInvoker;

    public OpenCodeEgressHttpMessageHandler()
    {
        _publicInternetInvoker = new HttpMessageInvoker(CreateInnerHandler());
        _privateNetworkInvoker = new HttpMessageInvoker(CreateInnerHandler());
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

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        return GetNetworkScope(request) == OpenCodeEgressNetworkScope.PrivateNetworkAllowed
            ? _privateNetworkInvoker.SendAsync(request, cancellationToken)
            : _publicInternetInvoker.SendAsync(request, cancellationToken);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _publicInternetInvoker.Dispose();
            _privateNetworkInvoker.Dispose();
        }

        base.Dispose(disposing);
    }

    private static OpenCodeEgressNetworkScope GetNetworkScope(HttpRequestMessage request)
    {
        return request.Options.TryGetValue(NetworkScopeKey, out var scope) && Enum.IsDefined(scope)
            ? scope
            : OpenCodeEgressNetworkScope.PublicInternetOnly;
    }

    private static SocketsHttpHandler CreateInnerHandler()
    {
        return new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            AutomaticDecompression = DecompressionMethods.None,
            UseProxy = false,
            UseCookies = false,
            PooledConnectionLifetime = TimeSpan.Zero,
            PooledConnectionIdleTimeout = TimeSpan.Zero,
            ConnectCallback = ConnectWithValidatedScopeAsync,
        };
    }

    private static async ValueTask<Stream> ConnectWithValidatedScopeAsync(
        SocketsHttpConnectionContext context,
        CancellationToken cancellationToken)
    {
        var scope = GetNetworkScope(context.InitialRequestMessage);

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
            return IsGloballyRoutableIPv4(address.GetAddressBytes());
        }

        return address.AddressFamily == AddressFamily.InterNetworkV6 && IsGloballyRoutableIPv6(address.GetAddressBytes());
    }

    private static bool IsGloballyRoutableIPv4(byte[] address)
    {
        // IPv4 has no single global-unicast prefix, so public egress subtracts the IANA special-purpose
        // and non-global blocks. Deliberately over-denying special-use space is safe because every egress
        // destination already requires an exact host policy permit.
        return !MatchesPrefix(address, [0, 0, 0, 0], 8)
            && !MatchesPrefix(address, [10, 0, 0, 0], 8)
            && !MatchesPrefix(address, [100, 64, 0, 0], 10)
            && !MatchesPrefix(address, [127, 0, 0, 0], 8)
            && !MatchesPrefix(address, [169, 254, 0, 0], 16)
            && !MatchesPrefix(address, [172, 16, 0, 0], 12)
            && !MatchesPrefix(address, [192, 0, 0, 0], 24)
            && !MatchesPrefix(address, [192, 0, 2, 0], 24)
            && !MatchesPrefix(address, [192, 31, 196, 0], 24)
            && !MatchesPrefix(address, [192, 52, 193, 0], 24)
            && !MatchesPrefix(address, [192, 88, 99, 0], 24)
            && !MatchesPrefix(address, [192, 168, 0, 0], 16)
            && !MatchesPrefix(address, [192, 175, 48, 0], 24)
            && !MatchesPrefix(address, [198, 18, 0, 0], 15)
            && !MatchesPrefix(address, [198, 51, 100, 0], 24)
            && !MatchesPrefix(address, [203, 0, 113, 0], 24)
            && !MatchesPrefix(address, [224, 0, 0, 0], 4)
            && !MatchesPrefix(address, [240, 0, 0, 0], 4);
    }

    private static bool IsGloballyRoutableIPv6(byte[] address)
    {
        // First require global unicast (2000::/3). This fail-closed outer boundary already excludes
        // loopback, unspecified, link-local, unique-local, multicast, IPv4-compatible, NAT64, and
        // discard-only space. Then subtract special-use allocations inside the global-unicast range.
        return MatchesPrefix(address, [0x20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 3)
            && !MatchesPrefix(address, [0x20, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 23)
            && !MatchesPrefix(address, [0x20, 0x01, 0x00, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 48)
            && !MatchesPrefix(address, [0x20, 0x01, 0x00, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 28)
            && !MatchesPrefix(address, [0x20, 0x01, 0x00, 0x20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 28)
            && !MatchesPrefix(address, [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 32)
            && !MatchesPrefix(address, [0x20, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 16)
            && !MatchesPrefix(address, [0x3f, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 20)
            && !MatchesPrefix(address, [0x5f, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 16);
    }

    private static bool MatchesPrefix(ReadOnlySpan<byte> address, ReadOnlySpan<byte> prefix, int prefixBits)
    {
        if (address.Length != prefix.Length || prefixBits < 0 || prefixBits > address.Length * 8)
        {
            return false;
        }

        var wholeBytes = prefixBits / 8;
        if (!address[..wholeBytes].SequenceEqual(prefix[..wholeBytes]))
        {
            return false;
        }

        var remainingBits = prefixBits % 8;
        if (remainingBits == 0)
        {
            return true;
        }

        var mask = (byte)(0xff << (8 - remainingBits));
        return (address[wholeBytes] & mask) == (prefix[wholeBytes] & mask);
    }

    private sealed class OpenCodeEgressNetworkScopeException : Exception
    {
        public OpenCodeEgressNetworkScopeException(string message)
            : base(message)
        {
        }
    }
}
