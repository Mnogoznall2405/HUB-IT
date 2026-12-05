using System.Net;
using System.Text;
using System.Text.Json;

namespace Hub.AgentIsolation;

internal sealed record OpenCodeEgressExecutionRequest(
    OpenCodeEgressRequestMetadata Metadata,
    OpenCodeEgressPermit Permit,
    byte[]? Body,
    string? AuditOperationId = null);

public sealed record OpenCodeEgressAuditEvent(
    string Method,
    Uri Url,
    int? StatusCode,
    long ResponseBytes,
    string Outcome,
    string? ErrorCode,
    string? OperationId = null);

public delegate Task OpenCodeEgressAuditCallback(OpenCodeEgressAuditEvent auditEvent, CancellationToken cancellationToken);

/// <summary>
/// Executes one policy-permitted egress request and writes its terminal frames through the bounded pipe pump.
/// Network credentials come only from the host permit; sandbox-supplied credential and hop-by-hop headers are not forwarded.
/// </summary>
internal sealed class OpenCodeEgressExecutor
{
    private const int OutboundChunkBytes = 64 * 1024;
    private static readonly HashSet<string> ForbiddenRequestHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "authorization",
        "cookie",
        "proxy-authorization",
        "host",
        "connection",
        "content-length",
        "transfer-encoding",
        "upgrade",
        "api-key",
        "te",
        "trailer",
        "keep-alive",
        "proxy-authenticate",
        "proxy-connection",
        "x-api-key",
        "openai-api-key",
        "anthropic-api-key",
        "x-goog-api-key",
    };

    private static readonly HashSet<string> ForbiddenResponseHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "connection",
        "content-length",
        "transfer-encoding",
        "upgrade",
        "set-cookie",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "keep-alive",
    };

    private readonly HttpMessageHandler _handler;
    private readonly PipeFrameWritePump _writePump;
    private readonly bool _disposeHandler;
    private readonly OpenCodeEgressAuditCallback? _auditCallback;

    public OpenCodeEgressExecutor(
        HttpMessageHandler handler,
        PipeFrameWritePump writePump,
        bool disposeHandler = false,
        OpenCodeEgressAuditCallback? auditCallback = null)
    {
        ArgumentNullException.ThrowIfNull(handler);
        if (handler is not IOpenCodeControlledEgressTransport)
        {
            throw new ArgumentException("Egress requires a controlled non-redirecting network-scope-enforcing transport.", nameof(handler));
        }

        _handler = handler;
        _writePump = writePump ?? throw new ArgumentNullException(nameof(writePump));
        _disposeHandler = disposeHandler;
        _auditCallback = auditCallback;
    }

    public async Task ExecuteAsync(
        uint streamId,
        OpenCodeEgressExecutionRequest execution,
        CancellationToken cancellationToken,
        Func<Task>? onCancellation = null)
    {
        ArgumentNullException.ThrowIfNull(execution);
        var terminalWritten = false;
        int? statusCode = null;
        var responseBytes = 0L;
        try
        {
            if (execution.Body is not null && execution.Body.LongLength > execution.Permit.MaxRequestBodyBytes)
            {
                throw new OpenCodeEgressExecutionException("request-too-large", "The egress request body exceeds the policy limit.");
            }

            using var timeout = new CancellationTokenSource(execution.Permit.TotalTimeout);
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeout.Token);
            using var request = CreateRequest(execution);
            OpenCodeEgressHttpMessageHandler.SetNetworkScope(request, execution.Permit.NetworkScope);
            using var client = new HttpClient(_handler, disposeHandler: false)
            {
                Timeout = Timeout.InfiniteTimeSpan,
            };
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linked.Token).ConfigureAwait(false);
            statusCode = (int)response.StatusCode;
            await WriteFrame(streamId, PipeFrameType.EgressResponseStart, linked.Token, JsonPayload(new
            {
                status = (int)response.StatusCode,
                statusText = response.ReasonPhrase ?? string.Empty,
                headers = SerializeResponseHeaders(response),
            })).ConfigureAwait(false);

            var total = 0L;
            if (!IsNullBodyStatus(response.StatusCode) && response.Content is not null)
            {
                await using var responseStream = await response.Content.ReadAsStreamAsync(linked.Token).ConfigureAwait(false);
                var buffer = new byte[OutboundChunkBytes];
                for (;;)
                {
                    var read = await responseStream.ReadAsync(buffer.AsMemory(0, buffer.Length), linked.Token).ConfigureAwait(false);
                    if (read == 0)
                    {
                        break;
                    }

                    total += read;
                    responseBytes = total;
                    if (total > execution.Permit.MaxResponseBodyBytes)
                    {
                        throw new OpenCodeEgressExecutionException("response-too-large", "The egress response body exceeds the policy limit.");
                    }

                    await WriteFrame(streamId, PipeFrameType.EgressResponseData, linked.Token, buffer.AsMemory(0, read).ToArray()).ConfigureAwait(false);
                }
            }

            await WriteFrame(streamId, PipeFrameType.EgressResponseEnd, linked.Token, ReadOnlyMemory<byte>.Empty).ConfigureAwait(false);
            terminalWritten = true;
            var failedStatus = statusCode is >= 400;
            await ReportAuditAsync(execution, statusCode, responseBytes, failedStatus ? "error" : "ok",
                failedStatus ? "upstream-http" : null, CancellationToken.None).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            await ReportAuditAsync(execution, statusCode, responseBytes, "cancelled", null, CancellationToken.None).ConfigureAwait(false);
            if (onCancellation is not null)
            {
                await onCancellation().ConfigureAwait(false);
            }
        }
        catch (Exception exception)
        {
            if (!terminalWritten)
            {
                var (code, message) = exception is OpenCodeEgressExecutionException controlled
                    ? (controlled.Code, controlled.Message)
                    : TransportError(exception);
                var outcome = code == "response-too-large" ? "response_too_large" : "error";
                await ReportAuditAsync(execution, statusCode, responseBytes, outcome, code, cancellationToken).ConfigureAwait(false);
                await TryWriteError(streamId, code, message, cancellationToken).ConfigureAwait(false);
            }
        }
    }

    private async Task ReportAuditAsync(
        OpenCodeEgressExecutionRequest execution,
        int? statusCode,
        long responseBytes,
        string outcome,
        string? errorCode,
        CancellationToken cancellationToken)
    {
        if (_auditCallback is null || execution.Permit.NetworkScope != OpenCodeEgressNetworkScope.PublicInternetOnly)
        {
            return;
        }

        try
        {
            await _auditCallback(
                new OpenCodeEgressAuditEvent(
                    execution.Metadata.Method,
                    execution.Metadata.Url,
                    statusCode,
                    responseBytes,
                    outcome,
                    errorCode,
                    execution.AuditOperationId),
                cancellationToken).ConfigureAwait(false);
        }
        catch
        {
        }
    }

    public void DisposeHandlerIfOwned()
    {
        if (_disposeHandler)
        {
            _handler.Dispose();
        }
    }

    private static HttpRequestMessage CreateRequest(OpenCodeEgressExecutionRequest execution)
    {
        var request = new HttpRequestMessage(new HttpMethod(execution.Metadata.Method.ToUpperInvariant()), execution.Metadata.Url);
        if (execution.Body is not null)
        {
            request.Content = new ByteArrayContent(execution.Body);
        }

        foreach (var header in execution.Metadata.Headers)
        {
            if (ForbiddenRequestHeaders.Contains(header.Key) || !execution.Permit.AllowedRequestHeaders.Contains(header.Key))
            {
                continue;
            }

            AddHeader(request, header.Key, header.Value);
        }

        foreach (var header in execution.Permit.InjectedHeaders)
        {
            AddHeader(request, header.Key, header.Value, replace: true);
        }

        return request;
    }

    private static void AddHeader(HttpRequestMessage request, string name, string value, bool replace = false)
    {
        if (name.IndexOfAny(['\r', '\n', ':']) >= 0 || value.IndexOfAny(['\r', '\n']) >= 0)
        {
            throw new OpenCodeEgressExecutionException("header-syntax", "An egress header contains invalid characters.");
        }

        var isContentHeader = name.StartsWith("content-", StringComparison.OrdinalIgnoreCase);
        if (isContentHeader)
        {
            if (request.Content is null)
            {
                return;
            }

            request.Content.Headers.Remove(name);
            if (!request.Content.Headers.TryAddWithoutValidation(name, value))
            {
                throw new OpenCodeEgressExecutionException("header-syntax", "An egress content header is invalid.");
            }

            return;
        }

        if (replace)
        {
            request.Headers.Remove(name);
        }

        if (!request.Headers.TryAddWithoutValidation(name, value))
        {
            throw new OpenCodeEgressExecutionException("header-syntax", "An egress request header is invalid.");
        }
    }

    private static IEnumerable<string[]> SerializeResponseHeaders(HttpResponseMessage response)
    {
        foreach (var header in response.Headers.Concat(response.Content?.Headers ?? Enumerable.Empty<KeyValuePair<string, IEnumerable<string>>>()))
        {
            if (ForbiddenResponseHeaders.Contains(header.Key))
            {
                continue;
            }

            foreach (var value in header.Value)
            {
                yield return [header.Key, value];
            }
        }
    }

    private async Task WriteFrame(uint streamId, PipeFrameType type, CancellationToken cancellationToken, ReadOnlyMemory<byte> payload)
    {
        var receipt = await _writePump.EnqueueAsync(new PipeFrame(type, streamId, payload), cancellationToken).ConfigureAwait(false);
        await receipt.Completion.WaitAsync(cancellationToken).ConfigureAwait(false);
    }

    private async Task TryWriteError(uint streamId, string code, string message, CancellationToken cancellationToken)
    {
        try
        {
            await WriteFrame(streamId, PipeFrameType.EgressError, cancellationToken, JsonPayload(new { code, message })).ConfigureAwait(false);
        }
        catch
        {
            // A broken shared pipe is session-fatal and is owned by the broker, not this logical stream.
        }
    }

    private static byte[] JsonPayload(object value)
    {
        return JsonSerializer.SerializeToUtf8Bytes(value);
    }

    private static bool IsNullBodyStatus(HttpStatusCode status)
    {
        var value = (int)status;
        return value is 101 or 103 or 204 or 205 or 304;
    }

    private static (string Code, string Message) TransportError(Exception exception)
    {
        if (exception is OperationCanceledException)
        {
            return ("timeout", "The egress request exceeded its policy deadline.");
        }

        return ("network", "The upstream network request failed.");
    }

    private sealed class OpenCodeEgressExecutionException : Exception
    {
        public OpenCodeEgressExecutionException(string code, string message)
            : base(message)
        {
            Code = code;
        }

        public string Code { get; }
    }
}
