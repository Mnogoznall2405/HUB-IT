using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;

namespace Hub.AgentIsolation;

internal enum OpenCodeCatalogProjectionKind
{
    ProviderList,
    ModelList,
    ModelDefault,
    AgentList,
    McpStatusList,
}

/// <summary>
/// Host-side response projection for the brokered OpenCode API. Catalog projections are
/// keep-list rewrites; the event projection is an incremental SSE block filter and never
/// buffers the stream as a whole.
/// </summary>
internal static class OpenCodeApiResponseProjection
{
    private const int MaxCreateSessionResponseTrackingBytes = 256 * 1024;
    private const long MaxSseEventBlockBytes = 8 * 1024 * 1024;

    internal static OpenCodeCreateSessionTracking? BeginCreateSessionTracking(
        OpenCodeApiRequestMetadata request,
        OpenCodeSessionFamilyTracker sessionFamily)
    {
        if (!IsCreateSessionRequest(request))
        {
            return null;
        }

        return sessionFamily.BeginCreateSession(TryGetRequestedCreateSessionId(request.Body));
    }

    internal static OpenCodeApiStream Decorate(
        OpenCodeApiStream stream,
        OpenCodeApiRequestMetadata request,
        OpenCodePipeBrokerOptions options,
        OpenCodeSessionFamilyTracker sessionFamily,
        OpenCodeCreateSessionTracking? createSessionTracking,
        Action<string>? sessionEnded = null)
    {
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(sessionFamily);

        var pathOnly = request.Path.Split('?', 2)[0];
        if (request.Method == "GET")
        {
            var catalogKind = pathOnly switch
            {
                "/api/provider" => OpenCodeCatalogProjectionKind.ProviderList,
                "/api/model" => OpenCodeCatalogProjectionKind.ModelList,
                "/api/model/default" => OpenCodeCatalogProjectionKind.ModelDefault,
                "/api/agent" => OpenCodeCatalogProjectionKind.AgentList,
                "/api/mcp" => OpenCodeCatalogProjectionKind.McpStatusList,
                _ => (OpenCodeCatalogProjectionKind?)null,
            };
            if (catalogKind.HasValue)
            {
                return CreateCatalogProjectionStream(stream, catalogKind.Value, options);
            }

            if (pathOnly == "/api/event")
            {
                return CreateEventProjectionStream(stream, options, sessionFamily, sessionEnded);
            }
        }

        if (createSessionTracking is not null && IsCreateSessionRequest(request))
        {
            return CreateObservedCreateSessionStream(stream, options, createSessionTracking);
        }

        return stream;
    }

    internal static byte[] ProjectCatalogBody(OpenCodeCatalogProjectionKind kind, byte[] body)
    {
        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 64 });
        }
        catch (JsonException exception)
        {
            throw InvalidCatalogResponse("The catalog response is malformed JSON.", exception);
        }

        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("data", out var data))
            {
                throw InvalidCatalogResponse("The catalog response must be an object containing a data field.");
            }

            using var output = new MemoryStream();
            using (var writer = new Utf8JsonWriter(output))
            {
                writer.WriteStartObject();
                if (!root.TryGetProperty("location", out var location)
                    || location.ValueKind != JsonValueKind.Object
                    || !location.TryGetProperty("directory", out var directory)
                    || directory.ValueKind != JsonValueKind.String)
                {
                    throw InvalidCatalogResponse("The catalog response location must contain a directory string.");
                }

                writer.WritePropertyName("location");
                writer.WriteStartObject();
                writer.WritePropertyName("directory");
                directory.WriteTo(writer);
                writer.WriteEndObject();
                writer.WritePropertyName("data");
                switch (kind)
                {
                    case OpenCodeCatalogProjectionKind.ProviderList:
                        WriteProjectedProviderList(data, writer);
                        break;
                    case OpenCodeCatalogProjectionKind.ModelList:
                        WriteProjectedModelList(data, writer);
                        break;
                    case OpenCodeCatalogProjectionKind.ModelDefault:
                        WriteProjectedModelDefault(data, writer);
                        break;
                    case OpenCodeCatalogProjectionKind.AgentList:
                        WriteProjectedAgentList(data, writer);
                        break;
                    case OpenCodeCatalogProjectionKind.McpStatusList:
                        WriteProjectedMcpStatusList(data, writer);
                        break;
                    default:
                        throw new ArgumentOutOfRangeException(nameof(kind), kind, "Unknown catalog projection kind.");
                }

                writer.WriteEndObject();
            }

            return output.ToArray();
        }
    }

    private static OpenCodeApiStream CreateCatalogProjectionStream(
        OpenCodeApiStream inner,
        OpenCodeCatalogProjectionKind kind,
        OpenCodePipeBrokerOptions options)
    {
        var output = Channel.CreateBounded<byte[]>(new BoundedChannelOptions(1)
        {
            SingleReader = false,
            SingleWriter = true,
            FullMode = BoundedChannelFullMode.Wait,
        });
        var responseStart = new TaskCompletionSource<OpenCodeApiResponseMetadata>(TaskCreationOptions.RunContinuationsAsynchronously);
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancellation = new CancellationTokenSource();
        _ = Task.Run(() => PumpCatalogProjectionAsync(inner, output, responseStart, completion, cancellation, kind, options));
        return new OpenCodeApiStream(
            inner.StreamId,
            responseStart.Task,
            output.Reader,
            completion.Task,
            () => CancelProjection(inner, cancellation));
    }

    private static async Task PumpCatalogProjectionAsync(
        OpenCodeApiStream inner,
        Channel<byte[]> output,
        TaskCompletionSource<OpenCodeApiResponseMetadata> responseStart,
        TaskCompletionSource completion,
        CancellationTokenSource cancellation,
        OpenCodeCatalogProjectionKind kind,
        OpenCodePipeBrokerOptions options)
    {
        try
        {
            var metadata = await inner.ResponseStart.WaitAsync(cancellation.Token).ConfigureAwait(false);
            using var buffered = new MemoryStream();
            await foreach (var chunk in inner.Body.ReadAllAsync(cancellation.Token).ConfigureAwait(false))
            {
                if (buffered.Length + chunk.Length > options.MaxApiResponseBodyBytes)
                {
                    throw new OpenCodePipeBrokerException("response-too-large", "A projected catalog response exceeds the broker byte limit.");
                }

                buffered.Write(chunk, 0, chunk.Length);
            }

            await inner.Completion.WaitAsync(cancellation.Token).ConfigureAwait(false);
            var projectedBody = buffered.ToArray();
            var projectedMetadata = metadata;
            if (metadata.Status is >= 200 and < 300)
            {
                projectedBody = ProjectCatalogBody(kind, projectedBody);
                projectedMetadata = WithFixedContentLength(metadata, projectedBody.Length);
            }
            else
            {
                projectedBody = CreateSanitizedUpstreamErrorBody(metadata.Status);
                projectedMetadata = WithSanitizedUpstreamErrorMetadata(metadata, projectedBody.Length);
            }

            responseStart.TrySetResult(projectedMetadata);
            if (projectedBody.Length > 0)
            {
                await output.Writer.WriteAsync(projectedBody, cancellation.Token).ConfigureAwait(false);
            }

            output.Writer.TryComplete();
            completion.TrySetResult();
        }
        catch (Exception exception)
        {
            var failure = await ResolveProjectionFailureAsync(inner, exception).ConfigureAwait(false);
            CompleteProjectionFailure(output, responseStart, completion, failure);
        }
    }

    private static OpenCodeApiStream CreateEventProjectionStream(
        OpenCodeApiStream inner,
        OpenCodePipeBrokerOptions options,
        OpenCodeSessionFamilyTracker sessionFamily,
        Action<string>? sessionEnded)
    {
        var output = Channel.CreateBounded<byte[]>(new BoundedChannelOptions(options.MaxApiResponseBufferedFrames)
        {
            SingleReader = false,
            SingleWriter = true,
            FullMode = BoundedChannelFullMode.Wait,
        });
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancellation = new CancellationTokenSource();
        var responseStart = AwaitEventResponseStartAsync(inner);
        _ = Task.Run(() => PumpEventProjectionAsync(inner, output, completion, cancellation, sessionFamily, options, sessionEnded));
        return new OpenCodeApiStream(
            inner.StreamId,
            responseStart,
            output.Reader,
            completion.Task,
            () => CancelProjection(inner, cancellation));
    }

    private static async Task<OpenCodeApiResponseMetadata> AwaitEventResponseStartAsync(OpenCodeApiStream inner)
    {
        var metadata = await inner.ResponseStart.ConfigureAwait(false);
        if (!IsEventStreamResponse(metadata))
        {
            if (metadata.Status is >= 200 and < 300)
            {
                return metadata;
            }

            var sanitizedBody = CreateSanitizedUpstreamErrorBody(metadata.Status);
            return WithSanitizedUpstreamErrorMetadata(metadata, sanitizedBody.Length);
        }

        return metadata with { Headers = WithoutFramingHeaders(metadata.Headers, stripTransferEncoding: true) };
    }

    private static async Task PumpEventProjectionAsync(
        OpenCodeApiStream inner,
        Channel<byte[]> output,
        TaskCompletionSource completion,
        CancellationTokenSource cancellation,
        OpenCodeSessionFamilyTracker sessionFamily,
        OpenCodePipeBrokerOptions options,
        Action<string>? sessionEnded)
    {
        try
        {
            var metadata = await inner.ResponseStart.WaitAsync(cancellation.Token).ConfigureAwait(false);
            if (!IsEventStreamResponse(metadata))
            {
                if (metadata.Status is >= 200 and < 300)
                {
                    await foreach (var chunk in inner.Body.ReadAllAsync(cancellation.Token).ConfigureAwait(false))
                    {
                        await output.Writer.WriteAsync(chunk, cancellation.Token).ConfigureAwait(false);
                    }
                }
                else
                {
                    // Error bodies are upstream-controlled implementation details. Return the
                    // host-generated shape and drain the original bytes without forwarding them.
                    var sanitizedBody = CreateSanitizedUpstreamErrorBody(metadata.Status);
                    await output.Writer.WriteAsync(sanitizedBody, cancellation.Token).ConfigureAwait(false);
                    await foreach (var chunk in inner.Body.ReadAllAsync(cancellation.Token).ConfigureAwait(false))
                    {
                        _ = chunk;
                    }
                }
            }
            else
            {
                var projector = new OpenCodeSseEventProjector(
                    sessionFamily, MaxSseEventBlockBytes, options.IsolatedWorkingDirectory, options.ExecutionSucceeded, sessionEnded);
                await foreach (var chunk in inner.Body.ReadAllAsync(cancellation.Token).ConfigureAwait(false))
                {
                    var blocks = await projector.AppendAsync(chunk, cancellation.Token).ConfigureAwait(false);
                    foreach (var block in blocks)
                    {
                        await output.Writer.WriteAsync(block, cancellation.Token).ConfigureAwait(false);
                    }
                }
            }

            await inner.Completion.WaitAsync(cancellation.Token).ConfigureAwait(false);
            output.Writer.TryComplete();
            completion.TrySetResult();
        }
        catch (Exception exception)
        {
            var failure = await ResolveProjectionFailureAsync(inner, exception).ConfigureAwait(false);
            CompleteProjectionFailure(output, responseStart: null, completion, failure);
        }
    }

    private static OpenCodeApiStream CreateObservedCreateSessionStream(
        OpenCodeApiStream inner,
        OpenCodePipeBrokerOptions options,
        OpenCodeCreateSessionTracking tracking)
    {
        var output = Channel.CreateBounded<byte[]>(new BoundedChannelOptions(options.MaxApiResponseBufferedFrames)
        {
            SingleReader = false,
            SingleWriter = true,
            FullMode = BoundedChannelFullMode.Wait,
        });
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancellation = new CancellationTokenSource();
        _ = Task.Run(() => PumpObservedCreateSessionAsync(inner, output, completion, cancellation, tracking));
        return new OpenCodeApiStream(
            inner.StreamId,
            inner.ResponseStart,
            output.Reader,
            completion.Task,
            () => CancelProjection(inner, cancellation));
    }

    private static async Task PumpObservedCreateSessionAsync(
        OpenCodeApiStream inner,
        Channel<byte[]> output,
        TaskCompletionSource completion,
        CancellationTokenSource cancellation,
        OpenCodeCreateSessionTracking tracking)
    {
        try
        {
            var metadata = await inner.ResponseStart.WaitAsync(cancellation.Token).ConfigureAwait(false);
            using var buffered = new MemoryStream();
            var trackingOverflow = false;
            await foreach (var chunk in inner.Body.ReadAllAsync(cancellation.Token).ConfigureAwait(false))
            {
                if (!trackingOverflow)
                {
                    if (buffered.Length + chunk.Length <= MaxCreateSessionResponseTrackingBytes)
                    {
                        buffered.Write(chunk, 0, chunk.Length);
                    }
                    else
                    {
                        trackingOverflow = true;
                    }
                }

                await output.Writer.WriteAsync(chunk, cancellation.Token).ConfigureAwait(false);
            }

            await inner.Completion.WaitAsync(cancellation.Token).ConfigureAwait(false);
            var created = false;
            string? responseSessionId = null;
            if (metadata.Status is >= 200 and < 300 && !trackingOverflow)
            {
                created = TryReadCreateSessionResponseId(buffered.ToArray(), out responseSessionId);
            }

            tracking.Complete(created, responseSessionId);
            output.Writer.TryComplete();
            completion.TrySetResult();
        }
        catch (Exception exception)
        {
            tracking.Abandon();
            var failure = await ResolveProjectionFailureAsync(inner, exception).ConfigureAwait(false);
            CompleteProjectionFailure(output, responseStart: null, completion, failure);
        }
    }


    private static void CancelProjection(OpenCodeApiStream inner, CancellationTokenSource cancellation)
    {
        try
        {
            inner.Cancel();
        }
        finally
        {
            cancellation.Cancel();
        }
    }

    private static async Task<Exception> ResolveProjectionFailureAsync(OpenCodeApiStream inner, Exception exception)
    {
        if (exception is OperationCanceledException && inner.Completion.IsFaulted)
        {
            try
            {
                await inner.Completion.ConfigureAwait(false);
            }
            catch (Exception innerException)
            {
                return innerException;
            }
        }

        return exception;
    }

    private static void CompleteProjectionFailure(
        Channel<byte[]> output,
        TaskCompletionSource<OpenCodeApiResponseMetadata>? responseStart,
        TaskCompletionSource completion,
        Exception failure)
    {
        output.Writer.TryComplete(failure);
        if (failure is OperationCanceledException)
        {
            responseStart?.TrySetCanceled();
            completion.TrySetCanceled();
            return;
        }

        responseStart?.TrySetException(failure);
        completion.TrySetException(failure);
    }

    private static bool IsEventStreamResponse(OpenCodeApiResponseMetadata metadata)
    {
        return metadata.Status is >= 200 and < 300
            && metadata.Headers.Any(header =>
                string.Equals(header.Key, "content-type", StringComparison.OrdinalIgnoreCase)
                && header.Value.Contains("text/event-stream", StringComparison.OrdinalIgnoreCase));
    }

    private static OpenCodeApiResponseMetadata WithFixedContentLength(OpenCodeApiResponseMetadata metadata, int contentLength)
    {
        var headers = WithoutFramingHeaders(metadata.Headers, stripTransferEncoding: true);
        headers.Add(new KeyValuePair<string, string>("content-length", contentLength.ToString(CultureInfo.InvariantCulture)));
        return metadata with { Headers = headers };
    }

    private static byte[] CreateSanitizedUpstreamErrorBody(int status)
    {
        using var output = new MemoryStream();
        using (var writer = new Utf8JsonWriter(output))
        {
            writer.WriteStartObject();
            writer.WriteNumber("status", status);
            writer.WriteString("message", "The upstream OpenCode request failed.");
            writer.WriteEndObject();
        }

        return output.ToArray();
    }

    private static OpenCodeApiResponseMetadata WithSanitizedUpstreamErrorMetadata(
        OpenCodeApiResponseMetadata metadata,
        int contentLength)
    {
        return metadata with
        {
            StatusText = SanitizedStatusText(metadata.Status),
            Headers =
            [
                new KeyValuePair<string, string>("content-type", "application/json"),
                new KeyValuePair<string, string>("content-length", contentLength.ToString(CultureInfo.InvariantCulture)),
            ],
        };
    }

    private static string SanitizedStatusText(int status)
    {
        return status switch
        {
            400 => "Bad Request",
            401 => "Unauthorized",
            403 => "Forbidden",
            404 => "Not Found",
            405 => "Method Not Allowed",
            408 => "Request Timeout",
            409 => "Conflict",
            429 => "Too Many Requests",
            500 => "Internal Server Error",
            502 => "Bad Gateway",
            503 => "Service Unavailable",
            504 => "Gateway Timeout",
            _ => "Upstream error",
        };
    }

    private static List<KeyValuePair<string, string>> WithoutFramingHeaders(
        IReadOnlyList<KeyValuePair<string, string>> headers,
        bool stripTransferEncoding)
    {
        var output = new List<KeyValuePair<string, string>>(headers.Count);
        foreach (var header in headers)
        {
            if (string.Equals(header.Key, "content-length", StringComparison.OrdinalIgnoreCase)
                || (stripTransferEncoding && string.Equals(header.Key, "transfer-encoding", StringComparison.OrdinalIgnoreCase)))
            {
                continue;
            }

            output.Add(header);
        }

        return output;
    }

    private static bool IsCreateSessionRequest(OpenCodeApiRequestMetadata request)
    {
        return request.Method == "POST" && request.Path.Split('?', 2)[0] == "/api/session";
    }

    private static string? TryGetRequestedCreateSessionId(byte[]? body)
    {
        if (body is null || body.Length == 0)
        {
            return null;
        }

        try
        {
            using var document = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 4 });
            return document.RootElement.ValueKind == JsonValueKind.Object
                && document.RootElement.TryGetProperty("id", out var idElement)
                && idElement.ValueKind == JsonValueKind.String
                && OpenCodeApiPolicy.IsValidSessionId(idElement.GetString())
                    ? idElement.GetString()
                    : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static bool TryReadCreateSessionResponseId(byte[] body, out string? sessionId)
    {
        sessionId = null;
        try
        {
            using var document = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 16 });
            if (document.RootElement.ValueKind != JsonValueKind.Object
                || !document.RootElement.TryGetProperty("data", out var data)
                || data.ValueKind != JsonValueKind.Object
                || !data.TryGetProperty("id", out var idElement)
                || idElement.ValueKind != JsonValueKind.String
                || !OpenCodeApiPolicy.IsValidSessionId(idElement.GetString()))
            {
                return false;
            }

            sessionId = idElement.GetString();
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static void WriteProjectedMcpStatusList(JsonElement data, Utf8JsonWriter writer)
    {
        RequireKind(data, JsonValueKind.Array, "MCP status list data");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        writer.WriteStartArray();
        foreach (var server in data.EnumerateArray())
        {
            if (server.ValueKind != JsonValueKind.Object
                || !server.TryGetProperty("name", out var nameElement)
                || nameElement.ValueKind != JsonValueKind.String
                || nameElement.GetString() is not ("hub" or "docs") || !server.TryGetProperty("status", out var status)
                || status.ValueKind != JsonValueKind.Object
                || !status.TryGetProperty("status", out var valueElement)
                || valueElement.ValueKind != JsonValueKind.String)
            {
                continue;
            }

            var name = nameElement.GetString()!;
            var value = valueElement.GetString();
            if (value is not ("connected" or "pending" or "disabled" or "failed" or "needs_auth") || !seen.Add(name))
            {
                continue;
            }

            writer.WriteStartObject();
            writer.WriteString("name", name);
            writer.WriteStartObject("status");
            writer.WriteString("status", value);
            if (value is "failed" or "needs_auth")
            {
                // The upstream error may include a URL, command line, or credentials.
                writer.WriteString("error", value == "failed" ? "MCP connection failed." : "MCP authentication required.");
            }
            writer.WriteEndObject();
            writer.WriteEndObject();
        }

        writer.WriteEndArray();
    }

    private static void WriteProjectedProviderList(JsonElement data, Utf8JsonWriter writer)
    {
        RequireKind(data, JsonValueKind.Array, "Provider list data");
        writer.WriteStartArray();
        foreach (var provider in data.EnumerateArray())
        {
            RequireKind(provider, JsonValueKind.Object, "A provider entry");
            writer.WriteStartObject();
            WriteRequiredString(provider, writer, "id");
            WriteOptionalString(provider, writer, "canonical");
            WriteOptionalString(provider, writer, "integrationID");
            WriteRequiredString(provider, writer, "name");
            writer.WriteEndObject();
        }

        writer.WriteEndArray();
    }

    private static void WriteProjectedModelList(JsonElement data, Utf8JsonWriter writer)
    {
        RequireKind(data, JsonValueKind.Array, "Model list data");
        writer.WriteStartArray();
        foreach (var model in data.EnumerateArray())
        {
            WriteProjectedModel(model, writer);
        }

        writer.WriteEndArray();
    }

    private static void WriteProjectedModelDefault(JsonElement data, Utf8JsonWriter writer)
    {
        if (data.ValueKind == JsonValueKind.Null)
        {
            writer.WriteNullValue();
            return;
        }

        WriteProjectedModel(data, writer);
    }

    private static void WriteProjectedModel(JsonElement model, Utf8JsonWriter writer)
    {
        RequireKind(model, JsonValueKind.Object, "A model entry");
        writer.WriteStartObject();
        WriteRequiredString(model, writer, "id");
        WriteRequiredString(model, writer, "modelID");
        WriteRequiredString(model, writer, "providerID");
        WriteOptionalString(model, writer, "family");
        WriteRequiredString(model, writer, "name");
        if (model.TryGetProperty("compatibility", out var compatibility))
        {
            RequireKind(compatibility, JsonValueKind.Object, "Model compatibility");
            if (compatibility.TryGetProperty("reasoningField", out var reasoningField))
            {
                RequireKind(reasoningField, JsonValueKind.String, "Model compatibility reasoningField");
                writer.WritePropertyName("compatibility");
                writer.WriteStartObject();
                writer.WritePropertyName("reasoningField");
                reasoningField.WriteTo(writer);
                writer.WriteEndObject();
            }
        }

        WriteOptionalString(model, writer, "package");
        WriteProjectedCapabilities(model, writer);
        WriteProjectedVariants(model, writer);
        WriteProjectedExperimental(model, writer);
        WriteProjectedTime(model, writer);
        WriteProjectedCost(model, writer);
        WriteRequiredString(model, writer, "status");
        WriteRequiredBoolean(model, writer, "enabled");
        WriteProjectedLimit(model, writer);
        writer.WriteEndObject();
    }

    private static void WriteProjectedCapabilities(JsonElement model, Utf8JsonWriter writer)
    {
        if (!model.TryGetProperty("capabilities", out var capabilities) || capabilities.ValueKind != JsonValueKind.Object)
        {
            throw InvalidCatalogResponse("A catalog entry must contain the object field 'capabilities'.");
        }

        writer.WritePropertyName("capabilities");
        writer.WriteStartObject();
        WriteRequiredBoolean(capabilities, writer, "tools");
        WriteOptionalStringArray(capabilities, writer, "freeform");
        WriteRequiredStringArray(capabilities, writer, "input");
        WriteRequiredStringArray(capabilities, writer, "output");
        WriteOptionalBoolean(capabilities, writer, "temperature");
        writer.WriteEndObject();
    }

    private static void WriteProjectedExperimental(JsonElement model, Utf8JsonWriter writer)
    {
        if (!model.TryGetProperty("experimental", out var experimental))
        {
            return;
        }

        RequireKind(experimental, JsonValueKind.Object, "Model experimental data");
        if (!experimental.TryGetProperty("speed", out var speed))
        {
            return;
        }

        RequireKind(speed, JsonValueKind.Object, "Model speed data");
        writer.WritePropertyName("experimental");
        writer.WriteStartObject();
        writer.WritePropertyName("speed");
        writer.WriteStartObject();
        WriteRequiredString(speed, writer, "base");
        WriteRequiredString(speed, writer, "id");
        WriteRequiredBoolean(speed, writer, "faster");
        writer.WriteEndObject();
        writer.WriteEndObject();
    }

    private static void WriteProjectedTime(JsonElement model, Utf8JsonWriter writer)
    {
        if (!model.TryGetProperty("time", out var time) || time.ValueKind != JsonValueKind.Object)
        {
            throw InvalidCatalogResponse("A catalog entry must contain the object field 'time'.");
        }

        writer.WritePropertyName("time");
        writer.WriteStartObject();
        WriteRequiredNumber(time, writer, "released");
        writer.WriteEndObject();
    }

    private static void WriteProjectedCost(JsonElement model, Utf8JsonWriter writer)
    {
        if (!model.TryGetProperty("cost", out var cost) || cost.ValueKind != JsonValueKind.Array)
        {
            throw InvalidCatalogResponse("A catalog entry must contain the array field 'cost'.");
        }

        writer.WritePropertyName("cost");
        writer.WriteStartArray();
        foreach (var entry in cost.EnumerateArray())
        {
            RequireKind(entry, JsonValueKind.Object, "A model cost entry");
            writer.WriteStartObject();
            if (entry.TryGetProperty("tier", out var tier))
            {
                RequireKind(tier, JsonValueKind.Object, "A model cost tier");
                writer.WritePropertyName("tier");
                writer.WriteStartObject();
                WriteRequiredString(tier, writer, "type");
                WriteRequiredInteger(tier, writer, "size");
                writer.WriteEndObject();
            }

            WriteRequiredNumber(entry, writer, "input");
            WriteRequiredNumber(entry, writer, "output");
            if (!entry.TryGetProperty("cache", out var cache) || cache.ValueKind != JsonValueKind.Object)
            {
                throw InvalidCatalogResponse("A model cost entry must contain the object field 'cache'.");
            }

            writer.WritePropertyName("cache");
            writer.WriteStartObject();
            WriteRequiredNumber(cache, writer, "read");
            WriteRequiredNumber(cache, writer, "write");
            writer.WriteEndObject();
            writer.WriteEndObject();
        }

        writer.WriteEndArray();
    }

    private static void WriteProjectedLimit(JsonElement model, Utf8JsonWriter writer)
    {
        if (!model.TryGetProperty("limit", out var limit) || limit.ValueKind != JsonValueKind.Object)
        {
            throw InvalidCatalogResponse("A catalog entry must contain the object field 'limit'.");
        }

        writer.WritePropertyName("limit");
        writer.WriteStartObject();
        WriteRequiredInteger(limit, writer, "context");
        WriteOptionalInteger(limit, writer, "input");
        WriteRequiredInteger(limit, writer, "output");
        writer.WriteEndObject();
    }

    private static void WriteProjectedVariants(JsonElement model, Utf8JsonWriter writer)
    {
        if (!model.TryGetProperty("variants", out var variants) || variants.ValueKind != JsonValueKind.Array)
        {
            throw InvalidCatalogResponse("A model entry must contain a variants array.");
        }

        writer.WritePropertyName("variants");
        writer.WriteStartArray();
        foreach (var variant in variants.EnumerateArray())
        {
            RequireKind(variant, JsonValueKind.Object, "A model variant");
            if (!variant.TryGetProperty("id", out var id) || id.ValueKind != JsonValueKind.String)
            {
                throw InvalidCatalogResponse("A model variant must contain a string id.");
            }

            writer.WriteStartObject();
            writer.WritePropertyName("id");
            id.WriteTo(writer);
            writer.WriteEndObject();
        }

        writer.WriteEndArray();
    }

    private static void WriteProjectedAgentList(JsonElement data, Utf8JsonWriter writer)
    {
        RequireKind(data, JsonValueKind.Array, "Agent list data");
        writer.WriteStartArray();
        foreach (var agent in data.EnumerateArray())
        {
            RequireKind(agent, JsonValueKind.Object, "An agent entry");
            writer.WriteStartObject();
            WriteRequiredString(agent, writer, "id");
            WriteRequiredString(agent, writer, "name");
            if (agent.TryGetProperty("model", out var model))
            {
                WriteProjectedAgentModel(model, writer);
            }

            writer.WritePropertyName("request");
            writer.WriteStartObject();
            writer.WriteStartObject("settings");
            writer.WriteEndObject();
            writer.WriteStartObject("headers");
            writer.WriteEndObject();
            writer.WriteStartObject("body");
            writer.WriteEndObject();
            writer.WriteEndObject();
            WriteOptionalString(agent, writer, "description");
            WriteRequiredString(agent, writer, "mode");
            WriteRequiredBoolean(agent, writer, "hidden");
            WriteOptionalString(agent, writer, "color");
            writer.WritePropertyName("permissions");
            writer.WriteStartArray();
            writer.WriteEndArray();
            writer.WriteEndObject();
        }

        writer.WriteEndArray();
    }

    private static void WriteProjectedAgentModel(JsonElement model, Utf8JsonWriter writer)
    {
        RequireKind(model, JsonValueKind.Object, "An agent model reference");
        writer.WritePropertyName("model");
        writer.WriteStartObject();
        WriteRequiredString(model, writer, "id");
        WriteRequiredString(model, writer, "providerID");
        WriteOptionalString(model, writer, "variant");
        writer.WriteEndObject();
    }

    private static void WriteRequiredString(JsonElement source, Utf8JsonWriter writer, string propertyName)
    {
        if (!source.TryGetProperty(propertyName, out var value) || value.ValueKind != JsonValueKind.String)
        {
            throw InvalidCatalogResponse($"A catalog entry must contain the string field '{propertyName}'.");
        }

        writer.WritePropertyName(propertyName);
        value.WriteTo(writer);
    }

    private static void WriteOptionalString(JsonElement source, Utf8JsonWriter writer, string propertyName)
    {
        if (!source.TryGetProperty(propertyName, out var value))
        {
            return;
        }

        RequireKind(value, JsonValueKind.String, $"Catalog field '{propertyName}'");
        writer.WritePropertyName(propertyName);
        value.WriteTo(writer);
    }

    private static void WriteRequiredNumber(JsonElement source, Utf8JsonWriter writer, string propertyName)
    {
        if (!source.TryGetProperty(propertyName, out var value) || value.ValueKind != JsonValueKind.Number)
        {
            throw InvalidCatalogResponse($"A catalog entry must contain the numeric field '{propertyName}'.");
        }

        writer.WritePropertyName(propertyName);
        value.WriteTo(writer);
    }

    private static void WriteRequiredInteger(JsonElement source, Utf8JsonWriter writer, string propertyName)
    {
        if (!source.TryGetProperty(propertyName, out var value)
            || value.ValueKind != JsonValueKind.Number
            || !value.TryGetInt64(out _))
        {
            throw InvalidCatalogResponse($"A catalog entry must contain the integer field '{propertyName}'.");
        }

        writer.WritePropertyName(propertyName);
        value.WriteTo(writer);
    }

    private static void WriteOptionalInteger(JsonElement source, Utf8JsonWriter writer, string propertyName)
    {
        if (!source.TryGetProperty(propertyName, out var value))
        {
            return;
        }

        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out _))
        {
            throw InvalidCatalogResponse($"Catalog field '{propertyName}' has an invalid JSON shape.");
        }

        writer.WritePropertyName(propertyName);
        value.WriteTo(writer);
    }

    private static void WriteRequiredStringArray(JsonElement source, Utf8JsonWriter writer, string propertyName)
    {
        if (!source.TryGetProperty(propertyName, out var value) || value.ValueKind != JsonValueKind.Array)
        {
            throw InvalidCatalogResponse($"A catalog entry must contain the array field '{propertyName}'.");
        }

        writer.WritePropertyName(propertyName);
        WriteStringArray(value, writer, propertyName);
    }

    private static void WriteOptionalStringArray(JsonElement source, Utf8JsonWriter writer, string propertyName)
    {
        if (!source.TryGetProperty(propertyName, out var value))
        {
            return;
        }

        if (value.ValueKind != JsonValueKind.Array)
        {
            throw InvalidCatalogResponse($"Catalog field '{propertyName}' has an invalid JSON shape.");
        }

        writer.WritePropertyName(propertyName);
        WriteStringArray(value, writer, propertyName);
    }

    private static void WriteStringArray(JsonElement value, Utf8JsonWriter writer, string propertyName)
    {
        writer.WriteStartArray();
        foreach (var item in value.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String)
            {
                throw InvalidCatalogResponse($"Catalog array field '{propertyName}' must contain only strings.");
            }

            item.WriteTo(writer);
        }

        writer.WriteEndArray();
    }

    private static void WriteRequiredBoolean(JsonElement source, Utf8JsonWriter writer, string propertyName)
    {
        if (!source.TryGetProperty(propertyName, out var value)
            || value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            throw InvalidCatalogResponse($"A catalog entry must contain the boolean field '{propertyName}'.");
        }

        writer.WritePropertyName(propertyName);
        value.WriteTo(writer);
    }

    private static void WriteOptionalBoolean(JsonElement source, Utf8JsonWriter writer, string propertyName)
    {
        if (!source.TryGetProperty(propertyName, out var value))
        {
            return;
        }

        if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            throw InvalidCatalogResponse($"Catalog field '{propertyName}' has an invalid JSON shape.");
        }

        writer.WritePropertyName(propertyName);
        value.WriteTo(writer);
    }

    private static void RequireKind(JsonElement value, JsonValueKind expected, string description)
    {
        if (value.ValueKind != expected)
        {
            throw InvalidCatalogResponse($"{description} has an invalid JSON shape.");
        }
    }

    private static OpenCodePipeBrokerException InvalidCatalogResponse(string message, Exception? innerException = null)
    {
        return innerException is null
            ? new OpenCodePipeBrokerException("projection-invalid-response", message)
            : new OpenCodePipeBrokerException("projection-invalid-response", message, innerException);
    }
}

internal sealed class OpenCodeSessionFamilyTracker(TimeProvider? timeProvider = null)
{
    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;
    private readonly object _sync = new();
    private readonly HashSet<string> _familySessions = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string?> _sessionParents = new(StringComparer.Ordinal);
    private readonly Dictionary<string, int> _pendingRootCreates = new(StringComparer.Ordinal);
    private TaskCompletionSource _familyChanged = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int _anonymousPendingCreates;

    internal OpenCodeCreateSessionTracking BeginCreateSession(string? requestedSessionId)
    {
        lock (_sync)
        {
            if (requestedSessionId is not null && OpenCodeApiPolicy.IsValidSessionId(requestedSessionId))
            {
                _pendingRootCreates[requestedSessionId] = _pendingRootCreates.TryGetValue(requestedSessionId, out var count)
                    ? count + 1
                    : 1;
            }
            else
            {
                _anonymousPendingCreates++;
            }

            PulseFamilyChangedNoLock();
        }

        return new OpenCodeCreateSessionTracking(this, requestedSessionId);
    }

    internal bool IsFamilySession(string sessionId)
    {
        lock (_sync)
        {
            return _familySessions.Contains(sessionId);
        }
    }

    internal void RegisterRestoredSession(string sessionId, string? parentSessionId)
    {
        lock (_sync)
        {
            if (!_familySessions.Contains(sessionId))
            {
                AddFamilySessionNoLock(sessionId, parentSessionId);
            }
        }
    }

    internal bool TryAdmitRootSessionCreated(string sessionId)
    {
        if (!OpenCodeApiPolicy.IsValidSessionId(sessionId))
        {
            return false;
        }

        lock (_sync)
        {
            if (_familySessions.Contains(sessionId))
            {
                return true;
            }

            if (!_pendingRootCreates.TryGetValue(sessionId, out var pendingCount))
            {
                return false;
            }

            if (pendingCount > 1)
            {
                _pendingRootCreates[sessionId] = pendingCount - 1;
            }
            else
            {
                _pendingRootCreates.Remove(sessionId);
            }

            AddFamilySessionNoLock(sessionId, parentId: null);
            return true;
        }
    }

    internal bool TryAdmitChildSessionCreated(string parentSessionId, string childSessionId)
    {
        if (!OpenCodeApiPolicy.IsValidSessionId(parentSessionId) || !OpenCodeApiPolicy.IsValidSessionId(childSessionId))
        {
            return false;
        }

        lock (_sync)
        {
            if (_familySessions.Contains(childSessionId))
            {
                return true;
            }

            if (!_familySessions.Contains(parentSessionId))
            {
                return false;
            }

            AddFamilySessionNoLock(childSessionId, parentSessionId);
            return true;
        }
    }

    internal void RegisterSubagentChild(string parentSessionId, string childSessionId)
    {
        _ = TryAdmitChildSessionCreated(parentSessionId, childSessionId);
    }

    internal void ForgetSession(string sessionId)
    {
        lock (_sync)
        {
            if (!_familySessions.Remove(sessionId))
            {
                return;
            }

            _sessionParents.Remove(sessionId);
            var frontier = new Queue<string>();
            frontier.Enqueue(sessionId);
            while (frontier.Count > 0)
            {
                var parent = frontier.Dequeue();
                var children = _sessionParents.Where(pair => pair.Value == parent).Select(pair => pair.Key).ToArray();
                foreach (var child in children)
                {
                    if (_familySessions.Remove(child))
                    {
                        _sessionParents.Remove(child);
                        frontier.Enqueue(child);
                    }
                }
            }

            PulseFamilyChangedNoLock();
        }
    }

    internal async Task<bool> WaitForFamilySessionAsync(
        string sessionId,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        var started = _time.GetTimestamp();
        for (;;)
        {
            Task familyChanged;
            lock (_sync)
            {
                if (_familySessions.Contains(sessionId))
                {
                    return true;
                }

                if (_anonymousPendingCreates == 0)
                {
                    return false;
                }

                familyChanged = _familyChanged.Task;
            }

            var remaining = timeout - _time.GetElapsedTime(started);
            if (remaining <= TimeSpan.Zero)
            {
                return false;
            }

            try
            {
                await familyChanged.WaitAsync(remaining, _time, cancellationToken).ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
                return false;
            }
        }
    }

    internal static readonly TimeSpan AnonymousCreateCorrelationTimeout = TimeSpan.FromSeconds(1);

    internal void FinishCreateSession(string? requestedSessionId, bool created, string? responseSessionId)
    {
        lock (_sync)
        {
            if (requestedSessionId is not null && OpenCodeApiPolicy.IsValidSessionId(requestedSessionId))
            {
                if (_pendingRootCreates.TryGetValue(requestedSessionId, out var count) && count > 1)
                {
                    _pendingRootCreates[requestedSessionId] = count - 1;
                }
                else
                {
                    _pendingRootCreates.Remove(requestedSessionId);
                }
            }
            else if (_anonymousPendingCreates > 0)
            {
                _anonymousPendingCreates--;
            }

            if (created
                && responseSessionId is not null
                && OpenCodeApiPolicy.IsValidSessionId(responseSessionId)
                && (requestedSessionId is null || string.Equals(requestedSessionId, responseSessionId, StringComparison.Ordinal)))
            {
                AddFamilySessionNoLock(responseSessionId, parentId: null);
            }

            PulseFamilyChangedNoLock();
        }
    }

    private void AddFamilySessionNoLock(string sessionId, string? parentId)
    {
        _familySessions.Add(sessionId);
        _sessionParents[sessionId] = parentId;
        PulseFamilyChangedNoLock();
    }

    private void PulseFamilyChangedNoLock()
    {
        var pulse = _familyChanged;
        _familyChanged = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        pulse.TrySetResult();
    }

}

internal sealed class OpenCodeCreateSessionTracking
{
    private readonly OpenCodeSessionFamilyTracker _tracker;
    private readonly string? _requestedSessionId;
    private int _completed;

    internal OpenCodeCreateSessionTracking(OpenCodeSessionFamilyTracker tracker, string? requestedSessionId)
    {
        _tracker = tracker;
        _requestedSessionId = requestedSessionId;
    }

    internal void Complete(bool created, string? responseSessionId)
    {
        if (Interlocked.Exchange(ref _completed, 1) == 0)
        {
            _tracker.FinishCreateSession(_requestedSessionId, created, responseSessionId);
        }
    }

    internal void Abandon()
    {
        Complete(created: false, responseSessionId: null);
    }
}

internal sealed class OpenCodeSseEventProjector
{
    private static readonly Encoding StrictUtf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    private static readonly HashSet<string> ForwardedEventTypes = new(StringComparer.Ordinal)
    {
        "server.connected",
        "session.created",
        "session.deleted",
        "session.renamed",
        "session.archived",
        "session.unarchived",
        "session.viewed",
        "session.permissions",
        "session.metadata.updated",
        "session.moved",
        "session.agent.selected",
        "session.model.selected",
        "session.usage.updated",
        "session.inbox.enqueued",
        "session.inbox.delivered",
        "session.inbox.cancelled",
        "session.inbox.delivery.changed",
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.step.started",
        "session.step.first-token",
        "session.step.streamed",
        "session.step.ended",
        "session.step.failed",
        "session.text.started",
        "session.text.delta",
        "session.text.ended",
        "session.reasoning.started",
        "session.reasoning.delta",
        "session.reasoning.ended",
        "session.tool.input.started",
        "session.tool.input.delta",
        "session.tool.input.ended",
        "session.tool.called",
        "session.tool.progress",
        "session.tool.success",
        "session.tool.failed",
        "session.retry.scheduled",
        "session.compaction.started",
        "session.compaction.delta",
        "session.compaction.ended",
        "session.compaction.failed",
        "session.instructions.updated",
        "session.synthetic",
        "session.skill.activated",
        "permission.asked",
        "permission.replied",
        "form.created",
        "form.replied",
        "form.cancelled",
        "provider.updated",
        "model.updated",
        "agent.updated",
        "experimental.job.updated",
        "project.updated",
        "session.revert.staged",
        "session.revert.cleared",
        "session.revert.committed",
    };

    private static readonly HashSet<string> SessionlessEventTypes = new(StringComparer.Ordinal)
    {
        "server.connected",
        "provider.updated",
        "model.updated",
        "agent.updated",
        "project.updated",
    };

    private readonly OpenCodeSessionFamilyTracker _sessionFamily;
    private readonly long _maxBlockBytes;
    private readonly string? _isolatedDirectory;
    private readonly Action<string, string>? _executionSucceeded;
    private readonly Action<string>? _sessionEnded;
    private readonly MemoryStream _partialLine = new();
    private readonly MemoryStream _currentBlock = new();

    internal OpenCodeSseEventProjector(
        OpenCodeSessionFamilyTracker sessionFamily,
        long maxBlockBytes,
        string? isolatedDirectory = null,
        Action<string, string>? executionSucceeded = null,
        Action<string>? sessionEnded = null)
    {
        _sessionFamily = sessionFamily ?? throw new ArgumentNullException(nameof(sessionFamily));
        if (maxBlockBytes <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(maxBlockBytes));
        }

        _maxBlockBytes = maxBlockBytes;
        _isolatedDirectory = isolatedDirectory is null ? null : OpenCodeApiPolicy.NormalizeDirectory(isolatedDirectory);
        _executionSucceeded = executionSucceeded;
        _sessionEnded = sessionEnded;
    }

    internal async ValueTask<IReadOnlyList<byte[]>> AppendAsync(ReadOnlyMemory<byte> chunk, CancellationToken cancellationToken)
    {
        var output = new List<byte[]>();
        var position = 0;
        while (position < chunk.Length)
        {
            var remaining = chunk[position..];
            var newlineOffset = remaining.Span.IndexOf((byte)'\n');
            if (newlineOffset < 0)
            {
                if (_partialLine.Length + remaining.Length > _maxBlockBytes)
                {
                    throw new OpenCodePipeBrokerException("projection-event-too-large", "An SSE event line exceeds the projection byte limit.");
                }

                _partialLine.Write(remaining.Span);
                break;
            }

            var lineLength = newlineOffset + 1;
            byte[] line;
            if (_partialLine.Length == 0)
            {
                line = remaining[..lineLength].ToArray();
            }
            else
            {
                if (_partialLine.Length + lineLength > _maxBlockBytes)
                {
                    throw new OpenCodePipeBrokerException("projection-event-too-large", "An SSE event line exceeds the projection byte limit.");
                }

                _partialLine.Write(remaining.Span[..lineLength]);
                line = _partialLine.ToArray();
                _partialLine.SetLength(0);
            }

            var completedBlock = await ProcessLineAsync(line, cancellationToken).ConfigureAwait(false);
            if (completedBlock is not null)
            {
                output.Add(completedBlock);
            }

            position += lineLength;
        }

        return output;
    }

    private async ValueTask<byte[]?> ProcessLineAsync(byte[] line, CancellationToken cancellationToken)
    {
        if (!IsBlankLine(line))
        {
            if (_currentBlock.Length + line.Length > _maxBlockBytes)
            {
                throw new OpenCodePipeBrokerException("projection-event-too-large", "An SSE event block exceeds the projection byte limit.");
            }

            _currentBlock.Write(line, 0, line.Length);
            return null;
        }

        if (_currentBlock.Length + line.Length > _maxBlockBytes)
        {
            throw new OpenCodePipeBrokerException("projection-event-too-large", "An SSE event block exceeds the projection byte limit.");
        }

        _currentBlock.Write(line, 0, line.Length);
        var block = _currentBlock.ToArray();
        _currentBlock.SetLength(0);
        return await ShouldForwardBlockAsync(block, cancellationToken).ConfigureAwait(false) ? block : null;
    }

    private async ValueTask<bool> ShouldForwardBlockAsync(byte[] block, CancellationToken cancellationToken)
    {
        string text;
        try
        {
            text = StrictUtf8.GetString(block);
        }
        catch (DecoderFallbackException)
        {
            return false;
        }

        var lines = text.Split('\n');
        if (lines.Length < 2)
        {
            return false;
        }

        var contentLineCount = lines.Length - 1;
        for (var index = 0; index < contentLineCount; index++)
        {
            if (lines[index].EndsWith('\r'))
            {
                lines[index] = lines[index][..^1];
            }
        }

        if (contentLineCount == 0 || lines[contentLineCount - 1].Length != 0)
        {
            return false;
        }

        var eventLines = lines.Take(contentLineCount - 1).ToArray();
        if (eventLines.Length == 0)
        {
            return false;
        }

        if (eventLines.All(line => line.StartsWith(':')))
        {
            return true;
        }

        if (eventLines.Length != 1 || !eventLines[0].StartsWith("data:", StringComparison.Ordinal))
        {
            return false;
        }

        var payload = eventLines[0]["data:".Length..];
        if (payload.StartsWith(' '))
        {
            payload = payload[1..];
        }

        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(payload, new JsonDocumentOptions { MaxDepth = 64 });
        }
        catch (JsonException)
        {
            return false;
        }

        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("type", out var typeElement)
                || typeElement.ValueKind != JsonValueKind.String)
            {
                return false;
            }

            var type = typeElement.GetString()!;
            if (!root.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object)
            {
                return false;
            }

            if (type == "mcp.status.changed")
            {
                return IsPinnedMcpStatusEvent(root, data);
            }

            if (!ForwardedEventTypes.Contains(type))
            {
                return false;
            }

            if (SessionlessEventTypes.Contains(type))
            {
                // OpenCode 2.4.3 includes a subscription identifier in the handshake.
                if (type == "server.connected" && data.TryGetProperty("stream", out var stream))
                {
                    return data.EnumerateObject().Count() == 1
                        && stream.ValueKind == JsonValueKind.String
                        && stream.GetString() is { Length: > 0 and <= 80 } id
                        && id.All(ch => char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_');
                }

                // Catalog-invalidation wire types have an empty payload.
                // Project updates carry the already-isolated project record and pass verbatim.
                return type == "project.updated" || !data.EnumerateObject().Any();
            }

            if (type == "session.created")
            {
                return await AdmitSessionCreatedAsync(data, cancellationToken).ConfigureAwait(false);
            }

            if (!TryGetSessionId(type, data, out var sessionId) || !_sessionFamily.IsFamilySession(sessionId!))
            {
                return false;
            }

            if (type is "session.deleted" or "session.execution.interrupted" or "session.execution.failed" or "session.execution.succeeded")
                _sessionEnded?.Invoke(sessionId!);

            if (type == "experimental.job.updated")
            {
                RegisterSubagentChild(data);
            }
            else if (type == "session.deleted")
            {
                _sessionFamily.ForgetSession(sessionId!);
            }
            else if (type == "session.execution.succeeded"
                && _executionSucceeded is not null
                && root.TryGetProperty("id", out var eventId)
                && eventId.ValueKind == JsonValueKind.String
                && OpenCodeApiPolicy.IsMessageId(eventId.GetString(), "evt_"))
            {
                _executionSucceeded(sessionId!, "msg_" + eventId.GetString()![4..]);
            }

            return true;
        }
    }

    private bool IsPinnedMcpStatusEvent(JsonElement root, JsonElement data)
    {
        // This event only invalidates the catalog. Do not relay raw status details or metadata.
        if (_isolatedDirectory is null
            || root.EnumerateObject().Count() != 5
            || !root.TryGetProperty("id", out var idElement) || idElement.ValueKind != JsonValueKind.String
            || idElement.GetString() is not { Length: > 4 and <= 80 } id
            || !id.StartsWith("evt_", StringComparison.Ordinal)
            || !id.All(ch => char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_')
            || !root.TryGetProperty("created", out var created) || created.ValueKind != JsonValueKind.Number
            || !created.TryGetInt64(out var timestamp) || timestamp < 0
            || data.EnumerateObject().Count() != 1
            || !data.TryGetProperty("server", out var server) || server.ValueKind != JsonValueKind.String
            || server.GetString() is not ("hub" or "docs")
            || !root.TryGetProperty("location", out var location) || location.ValueKind != JsonValueKind.Object
            || location.EnumerateObject().Count() != 1
            || !location.TryGetProperty("directory", out var directoryElement) || directoryElement.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        var directory = directoryElement.GetString()!;
        if (!Path.IsPathFullyQualified(directory))
        {
            return false;
        }

        try
        {
            return string.Equals(OpenCodeApiPolicy.NormalizeDirectory(directory), _isolatedDirectory, StringComparison.OrdinalIgnoreCase);
        }
        catch (ArgumentException)
        {
            return false;
        }
    }

    private async ValueTask<bool> AdmitSessionCreatedAsync(JsonElement data, CancellationToken cancellationToken)
    {
        if (!TryGetDirectSessionId(data, out var sessionId))
        {
            return false;
        }

        string? parentSessionId = null;
        if (data.TryGetProperty("parentID", out var parentElement))
        {
            if (parentElement.ValueKind != JsonValueKind.String || !OpenCodeApiPolicy.IsValidSessionId(parentElement.GetString()))
            {
                return false;
            }

            parentSessionId = parentElement.GetString();
        }

        if (parentSessionId is not null)
        {
            return _sessionFamily.TryAdmitChildSessionCreated(parentSessionId, sessionId!);
        }

        if (_sessionFamily.TryAdmitRootSessionCreated(sessionId!))
        {
            return true;
        }

        return await _sessionFamily.WaitForFamilySessionAsync(
            sessionId!,
            OpenCodeSessionFamilyTracker.AnonymousCreateCorrelationTimeout,
            cancellationToken).ConfigureAwait(false);
    }

    private void RegisterSubagentChild(JsonElement data)
    {
        if (!data.TryGetProperty("info", out var info)
            || info.ValueKind != JsonValueKind.Object
            || !info.TryGetProperty("sessionID", out var parentElement)
            || parentElement.ValueKind != JsonValueKind.String
            || !info.TryGetProperty("childSessionID", out var childElement)
            || childElement.ValueKind != JsonValueKind.String)
        {
            return;
        }

        _sessionFamily.RegisterSubagentChild(parentElement.GetString()!, childElement.GetString()!);
    }

    private static bool TryGetSessionId(string type, JsonElement data, out string? sessionId)
    {
        sessionId = null;
        if (type == "form.created")
        {
            if (!data.TryGetProperty("form", out var form) || form.ValueKind != JsonValueKind.Object)
            {
                return false;
            }

            return TryGetDirectSessionId(form, out sessionId);
        }

        if (type == "experimental.job.updated")
        {
            if (!data.TryGetProperty("info", out var info) || info.ValueKind != JsonValueKind.Object)
            {
                return false;
            }

            return TryGetDirectSessionId(info, out sessionId);
        }

        return TryGetDirectSessionId(data, out sessionId);
    }

    private static bool TryGetDirectSessionId(JsonElement source, out string? sessionId)
    {
        sessionId = null;
        if (!source.TryGetProperty("sessionID", out var sessionIdElement)
            || sessionIdElement.ValueKind != JsonValueKind.String
            || !OpenCodeApiPolicy.IsValidSessionId(sessionIdElement.GetString()))
        {
            return false;
        }

        sessionId = sessionIdElement.GetString();
        return true;
    }

    private static bool IsBlankLine(byte[] line)
    {
        var length = line.Length;
        if (length > 0 && line[length - 1] == (byte)'\n')
        {
            length--;
        }

        if (length > 0 && line[length - 1] == (byte)'\r')
        {
            length--;
        }

        return length == 0;
    }
}
