using System.Diagnostics;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Text;
using Hub.Assistant.Preflight.Core;
using Hub.Assistant.Preflight.Network;

namespace Hub.Assistant.Preflight.Checks;

public sealed class NetworkCanaryCheck : IPreflightCheck
{
    private static readonly TimeSpan DnsTimeout = TimeSpan.FromSeconds(4);
    private static readonly TimeSpan ConnectTimeout = TimeSpan.FromSeconds(4);
    private static readonly TimeSpan TlsTimeout = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan HttpTimeout = TimeSpan.FromSeconds(6);

    public string Id => "network.direct-proxy-canary";

    public string Name => "Direct versus system-proxy network canary";

    public async Task<CheckOutcome> RunAsync(PreflightRunContext context, CancellationToken cancellationToken)
    {
        var probeTasks = context.NetworkTargets
            .SelectMany(target => new[]
            {
                ProbeTargetModeAsync(target, useSystemProxy: false, cancellationToken),
                ProbeTargetModeAsync(target, useSystemProxy: true, cancellationToken),
            })
            .ToArray();
        var probes = await Task.WhenAll(probeTasks).ConfigureAwait(false);
        var targetSummaries = context.NetworkTargets.Select(target => SummarizeTarget(target, probes)).ToArray();
        var allDirectSucceeded = targetSummaries.All(summary => summary.DirectSucceeded);
        var allSystemSucceeded = targetSummaries.All(summary => summary.SystemSucceeded);
        var allTlsSucceeded = probes.All(probe => string.Equals(probe["tlsStatus"] as string, "pass", StringComparison.Ordinal));

        var evidence = new Dictionary<string, object?>
        {
            ["scope"] = "Unauthenticated HTTPS DNS/TLS/HEAD/GET probes only; no POST, no LLM endpoint invocation, no credentials, no redirects, no response bodies collected.",
            ["requestedHosts"] = context.RequestedHostStrings,
            ["probes"] = probes,
            ["targets"] = targetSummaries.Select(summary => summary.Evidence).ToArray(),
        };

        if (allDirectSucceeded && allSystemSucceeded && allTlsSucceeded)
        {
            return CheckOutcome.Passed("Direct and system-proxy HTTPS probes reached every configured host.", evidence);
        }

        var errorCodes = targetSummaries
            .Where(summary => !summary.DirectSucceeded)
            .Select(summary => "NET:DIRECT:" + summary.Target.ToString())
            .ToArray();
        if (!allDirectSucceeded)
        {
            return CheckOutcome.Failed(
                "At least one configured host was not reachable through the broker-equivalent direct HTTPS path (UseProxy=false).",
                evidence,
                errorCodes);
        }

        return CheckOutcome.Warning(
            "Direct HTTPS probes reached every configured host, but system-proxy or auxiliary TLS/DNS evidence differs; review the detailed probes for proxy mismatch risk.",
            evidence,
            errorCodes);
    }

    private static TargetNetworkSummary SummarizeTarget(NetworkTarget target, IReadOnlyList<Dictionary<string, object?>> probes)
    {
        var direct = probes.Single(probe => string.Equals(probe["target"] as string, target.ToString(), StringComparison.OrdinalIgnoreCase) && string.Equals(probe["mode"] as string, "direct", StringComparison.Ordinal));
        var system = probes.Single(probe => string.Equals(probe["target"] as string, target.ToString(), StringComparison.OrdinalIgnoreCase) && string.Equals(probe["mode"] as string, "system-proxy", StringComparison.Ordinal));
        var directSucceeded = ProbeTransportSucceeded(direct);
        var systemSucceeded = ProbeTransportSucceeded(system);
        return new TargetNetworkSummary(
            target,
            directSucceeded,
            systemSucceeded,
            new Dictionary<string, object?>
            {
                ["target"] = target.ToString(),
                ["directSucceeded"] = directSucceeded,
                ["systemProxySucceeded"] = systemSucceeded,
                ["proxyMismatch"] = directSucceeded != systemSucceeded,
            });
    }

    private static bool ProbeTransportSucceeded(IReadOnlyDictionary<string, object?> probe)
    {
        if (!probe.TryGetValue("http", out var httpValue) || httpValue is not IReadOnlyDictionary<string, object?> http)
        {
            return false;
        }

        return HasHttpResponse(http, "head") || HasHttpResponse(http, "get");
    }

    private static bool HasHttpResponse(IReadOnlyDictionary<string, object?> http, string method)
    {
        return http.TryGetValue(method, out var value)
            && value is IReadOnlyDictionary<string, object?> methodProbe
            && methodProbe.TryGetValue("outcome", out var outcome)
            && string.Equals(outcome as string, "http-response", StringComparison.Ordinal);
    }

    private static async Task<Dictionary<string, object?>> ProbeTargetModeAsync(NetworkTarget target, bool useSystemProxy, CancellationToken cancellationToken)
    {
        var stopwatch = Stopwatch.StartNew();
        var result = new Dictionary<string, object?>
        {
            ["target"] = target.ToString(),
            ["host"] = target.Host,
            ["port"] = target.Port,
            ["mode"] = useSystemProxy ? "system-proxy" : "direct",
        };
        try
        {
            result["dns"] = await ProbeDnsAsync(target, useSystemProxy, cancellationToken).ConfigureAwait(false);
            var tls = await ProbeTlsAsync(target, useSystemProxy, cancellationToken).ConfigureAwait(false);
            result["tls"] = tls;
            result["tlsStatus"] = tls.TryGetValue("status", out var tlsStatus) ? tlsStatus as string : "unknown";
            result["http"] = await ProbeHttpAsync(target, useSystemProxy, cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            result["unhandledErrorType"] = exception.GetType().FullName;
            result["unhandledError"] = exception.Message;
        }

        stopwatch.Stop();
        result["durationMs"] = stopwatch.ElapsedMilliseconds;
        return result;
    }

    private static async Task<IReadOnlyDictionary<string, object?>> ProbeDnsAsync(NetworkTarget target, bool useSystemProxy, CancellationToken cancellationToken)
    {
        var evidence = new Dictionary<string, object?>
        {
            ["scope"] = useSystemProxy ? "local resolver only; a system proxy may resolve the target remotely" : "local resolver used by the direct path",
        };
        var stopwatch = Stopwatch.StartNew();
        try
        {
            var addresses = await Dns.GetHostAddressesAsync(target.Host).WaitAsync(DnsTimeout, cancellationToken).ConfigureAwait(false);
            stopwatch.Stop();
            evidence["status"] = "pass";
            evidence["latencyMs"] = stopwatch.ElapsedMilliseconds;
            evidence["addressCount"] = addresses.Length;
            evidence["addressFamilies"] = addresses.Select(address => address.AddressFamily.ToString()).Distinct(StringComparer.Ordinal).ToArray();
        }
        catch (Exception exception) when (!cancellationToken.IsCancellationRequested && (exception is SocketException or TimeoutException or OperationCanceledException))
        {
            stopwatch.Stop();
            evidence["status"] = exception is TimeoutException ? "timeout" : "fail";
            evidence["latencyMs"] = stopwatch.ElapsedMilliseconds;
            evidence["exceptionType"] = exception.GetType().FullName;
            evidence["error"] = exception.Message;
            if (exception is SocketException socketException)
            {
                evidence["socketError"] = socketException.SocketErrorCode.ToString();
                evidence["nativeError"] = socketException.NativeErrorCode;
            }
        }

        return evidence;
    }

    private static async Task<IReadOnlyDictionary<string, object?>> ProbeTlsAsync(NetworkTarget target, bool useSystemProxy, CancellationToken cancellationToken)
    {
        var evidence = new Dictionary<string, object?>();
        var totalStopwatch = Stopwatch.StartNew();
        string connectHost = target.Host;
        var connectPort = target.Port;
        Uri? proxyUri = null;
        var useProxyConnect = false;
        try
        {
            if (useSystemProxy)
            {
                var proxyEvidence = new Dictionary<string, object?>();
                evidence["proxy"] = proxyEvidence;
                var systemProxy = WebRequest.GetSystemWebProxy();
                var bypassed = systemProxy.IsBypassed(target.Uri);
                proxyEvidence["targetBypassed"] = bypassed;
                if (!bypassed)
                {
                    proxyUri = systemProxy.GetProxy(target.Uri);
                    if (proxyUri is null)
                    {
                        proxyEvidence["error"] = "The system proxy resolver returned no proxy URI.";
                        evidence["status"] = "proxy-resolution-failed";
                        return evidence;
                    }

                    proxyEvidence["scheme"] = proxyUri.Scheme;
                    proxyEvidence["host"] = proxyUri.DnsSafeHost;
                    proxyEvidence["port"] = proxyUri.Port;
                    if (!string.Equals(proxyUri.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase))
                    {
                        proxyEvidence["unsupportedReason"] = "The manual TLS canary supports plain HTTP CONNECT proxies; HTTPS-proxy tunneling is not implemented in this foundation pass.";
                        evidence["status"] = "unsupported-proxy-scheme";
                        return evidence;
                    }

                    connectHost = proxyUri.DnsSafeHost;
                    connectPort = proxyUri.Port;
                    useProxyConnect = true;
                }
            }

            using var tcpClient = new TcpClient { NoDelay = true };
            var connectStopwatch = Stopwatch.StartNew();
            await tcpClient.ConnectAsync(connectHost, connectPort).WaitAsync(ConnectTimeout, cancellationToken).ConfigureAwait(false);
            connectStopwatch.Stop();
            evidence["tcpConnectMs"] = connectStopwatch.ElapsedMilliseconds;
            evidence["connectHost"] = connectHost;
            evidence["connectPort"] = connectPort;
            var stream = tcpClient.GetStream();

            if (useProxyConnect)
            {
                var connectTunnelStopwatch = Stopwatch.StartNew();
                var tunnelStatus = await EstablishProxyTunnelAsync(stream, target, cancellationToken).ConfigureAwait(false);
                connectTunnelStopwatch.Stop();
                evidence["proxyConnectMs"] = connectTunnelStopwatch.ElapsedMilliseconds;
                evidence["proxyConnectStatus"] = tunnelStatus;
            }

            await using var sslStream = new SslStream(stream, leaveInnerStreamOpen: false);
            var tlsStopwatch = Stopwatch.StartNew();
            var options = new SslClientAuthenticationOptions
            {
                TargetHost = target.Host,
                EnabledSslProtocols = SslProtocols.None,
                CertificateRevocationCheckMode = System.Security.Cryptography.X509Certificates.X509RevocationMode.NoCheck,
            };
            await sslStream.AuthenticateAsClientAsync(options, cancellationToken).WaitAsync(TlsTimeout, cancellationToken).ConfigureAwait(false);
            tlsStopwatch.Stop();
            evidence["status"] = "pass";
            evidence["tlsHandshakeMs"] = tlsStopwatch.ElapsedMilliseconds;
            evidence["sslProtocol"] = sslStream.SslProtocol.ToString();
            evidence["cipherAlgorithm"] = sslStream.CipherAlgorithm.ToString();
        }
        catch (Exception exception) when (!cancellationToken.IsCancellationRequested && (exception is SocketException or IOException or AuthenticationException or TimeoutException or InvalidDataException or ProxyConnectException or InvalidOperationException or OperationCanceledException))
        {
            evidence["status"] = exception is TimeoutException ? "timeout" : "fail";
            evidence["exceptionType"] = exception.GetType().FullName;
            evidence["error"] = exception.Message;
            if (exception is SocketException socketException)
            {
                evidence["socketError"] = socketException.SocketErrorCode.ToString();
                evidence["nativeError"] = socketException.NativeErrorCode;
            }

            if (exception is ProxyConnectException proxyConnectException)
            {
                evidence["proxyConnectHttpStatus"] = proxyConnectException.StatusCode;
                evidence["status"] = "proxy-connect-denied";
            }
        }
        finally
        {
            totalStopwatch.Stop();
            evidence["totalMs"] = totalStopwatch.ElapsedMilliseconds;
        }

        return evidence;
    }

    private static async Task<int> EstablishProxyTunnelAsync(NetworkStream stream, NetworkTarget target, CancellationToken cancellationToken)
    {
        var authority = target.Host + ":" + target.Port.ToString(System.Globalization.CultureInfo.InvariantCulture);
        var request = "CONNECT " + authority + " HTTP/1.1\r\nHost: " + authority + "\r\nProxy-Connection: keep-alive\r\nUser-Agent: HUBIT-Assistant-Preflight/0.1\r\n\r\n";
        var bytes = Encoding.ASCII.GetBytes(request);
        await stream.WriteAsync(bytes, 0, bytes.Length, cancellationToken).WaitAsync(ConnectTimeout, cancellationToken).ConfigureAwait(false);
        var headerBytes = await ReadHeaderBytesAsync(stream, 16 * 1024, ConnectTimeout, cancellationToken).ConfigureAwait(false);
        var headerText = Encoding.ASCII.GetString(headerBytes);
        var firstLine = headerText.Split("\r\n", StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? string.Empty;
        var parts = firstLine.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length < 2 || !int.TryParse(parts[1], out var statusCode))
        {
            throw new InvalidDataException("The system proxy returned a malformed CONNECT response.");
        }

        if (statusCode != 200)
        {
            throw new ProxyConnectException(statusCode, $"The system proxy CONNECT tunnel returned HTTP {statusCode}.");
        }

        return statusCode;
    }

    private static async Task<IReadOnlyDictionary<string, object?>> ProbeHttpAsync(NetworkTarget target, bool useSystemProxy, CancellationToken cancellationToken)
    {
        using var handler = new HttpClientHandler
        {
            AllowAutoRedirect = false,
            AutomaticDecompression = DecompressionMethods.None,
            UseCookies = false,
            UseDefaultCredentials = false,
            UseProxy = useSystemProxy,
        };
        using var client = new HttpClient(handler, disposeHandler: true);
        client.Timeout = Timeout.InfiniteTimeSpan;
        var evidence = new Dictionary<string, object?>
        {
            ["useProxy"] = useSystemProxy,
            ["redirectsEnabled"] = false,
            ["credentialsUsed"] = false,
        };
        var head = await SendHttpProbeAsync(client, target, HttpMethod.Head, cancellationToken).ConfigureAwait(false);
        evidence["head"] = head;
        if (head.TryGetValue("outcome", out var outcome) && string.Equals(outcome as string, "http-response", StringComparison.Ordinal))
        {
            evidence["get"] = await SendHttpProbeAsync(client, target, HttpMethod.Get, cancellationToken).ConfigureAwait(false);
        }
        else
        {
            evidence["get"] = new Dictionary<string, object?>
            {
                ["outcome"] = "skipped-head-transport-failed",
            };
        }

        return evidence;
    }

    private static async Task<IReadOnlyDictionary<string, object?>> SendHttpProbeAsync(HttpClient client, NetworkTarget target, HttpMethod method, CancellationToken cancellationToken)
    {
        var evidence = new Dictionary<string, object?>
        {
            ["method"] = method.Method,
        };
        using var timeoutCancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutCancellation.CancelAfter(HttpTimeout);
        var stopwatch = Stopwatch.StartNew();
        try
        {
            using var request = new HttpRequestMessage(method, target.Uri);
            request.Version = HttpVersion.Version11;
            request.VersionPolicy = HttpVersionPolicy.RequestVersionExact;
            request.Headers.UserAgent.ParseAdd("HUBIT-Assistant-Preflight/0.1");
            request.Headers.ConnectionClose = true;
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeoutCancellation.Token).ConfigureAwait(false);
            stopwatch.Stop();
            evidence["outcome"] = "http-response";
            evidence["statusCode"] = (int)response.StatusCode;
            evidence["reasonPhrase"] = response.ReasonPhrase;
            evidence["httpVersion"] = response.Version.ToString();
            evidence["latencyMs"] = stopwatch.ElapsedMilliseconds;
            evidence["responseBodyRead"] = false;
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested && timeoutCancellation.IsCancellationRequested)
        {
            stopwatch.Stop();
            evidence["outcome"] = "timeout";
            evidence["latencyMs"] = stopwatch.ElapsedMilliseconds;
        }
        catch (Exception exception) when (!cancellationToken.IsCancellationRequested && (exception is HttpRequestException or IOException or SocketException or AuthenticationException or TaskCanceledException))
        {
            stopwatch.Stop();
            evidence["outcome"] = "transport-error";
            evidence["latencyMs"] = stopwatch.ElapsedMilliseconds;
            evidence["exceptionType"] = exception.GetType().FullName;
            evidence["error"] = exception.Message;
            if (exception is HttpRequestException httpRequestException && httpRequestException.StatusCode.HasValue)
            {
                evidence["statusCode"] = (int)httpRequestException.StatusCode.Value;
            }
        }

        return evidence;
    }

    private static async Task<byte[]> ReadHeaderBytesAsync(Stream stream, int maxBytes, TimeSpan timeout, CancellationToken cancellationToken)
    {
        using var memory = new MemoryStream();
        var buffer = new byte[1024];
        for (;;)
        {
            if (memory.Length >= maxBytes)
            {
                throw new InvalidDataException("HTTP response headers exceeded the diagnostic limit.");
            }

            var readTask = stream.ReadAsync(buffer, 0, buffer.Length, cancellationToken);
            var read = await readTask.WaitAsync(timeout, cancellationToken).ConfigureAwait(false);
            if (read == 0)
            {
                break;
            }

            memory.Write(buffer, 0, read);
            var bytes = memory.ToArray();
            var terminator = IndexOfHeaderTerminator(bytes);
            if (terminator >= 0)
            {
                return bytes[..(terminator + 4)];
            }
        }

        throw new InvalidDataException("The peer closed the connection before HTTP response headers completed.");
    }

    private static int IndexOfHeaderTerminator(byte[] bytes)
    {
        for (var index = 0; index <= bytes.Length - 4; index++)
        {
            if (bytes[index] == (byte)'\r'
                && bytes[index + 1] == (byte)'\n'
                && bytes[index + 2] == (byte)'\r'
                && bytes[index + 3] == (byte)'\n')
            {
                return index;
            }
        }

        return -1;
    }

    private sealed record TargetNetworkSummary(
        NetworkTarget Target,
        bool DirectSucceeded,
        bool SystemSucceeded,
        IReadOnlyDictionary<string, object?> Evidence);

    private sealed class ProxyConnectException : Exception
    {
        internal ProxyConnectException(int statusCode, string message)
            : base(message)
        {
            StatusCode = statusCode;
        }

        internal int StatusCode { get; }
    }
}
