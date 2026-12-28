using System.Text;
using System.Text.Json;
using System.Threading.Channels;

namespace Hub.AgentIsolation;

public sealed partial class OpenCodePipeBroker
{
    internal void RegisterRestoredSession(string sessionId, string? parentSessionId) =>
        _sessionFamily.RegisterRestoredSession(sessionId, parentSessionId);

    public async ValueTask<OpenCodeApiStream> StartApiRequestAsync(
        OpenCodeApiRequestMetadata request,
        CancellationToken cancellationToken = default)
    {
        var normalizedRequest = ValidateAndNormalizeApiRequest(request);
        if (normalizedRequest.Path.EndsWith("/hub-document", StringComparison.Ordinal))
        {
            // Only Desktop may implement this local action; never send it to the sandbox.
            return CreateDocumentActionResponse(Task.FromResult(404), static () => { });
        }

        var path = normalizedRequest.Path.Split('?', 2)[0];
        if (normalizedRequest.Method == "POST" && path.StartsWith("/api/session/", StringComparison.Ordinal)
            && path.EndsWith("/interrupt", StringComparison.Ordinal))
        {
            RevokeWebUses(path.Split('/')[3]);
        }

        return await StartValidatedApiRequestAsync(normalizedRequest, cancellationToken).ConfigureAwait(false);
    }

    public ValueTask<OpenCodeApiStream> StartDocumentDownloadAsync(string name, CancellationToken cancellationToken = default)
    {
        if (!OpenCodeApiPolicy.IsDocumentDownloadName(name))
        {
            throw new ArgumentException("The document download name is invalid.", nameof(name));
        }

        // This privileged host-side operation intentionally bypasses the frame-facing API policy.
        // The iframe contract exposes only saved-document actions; raw bytes may be consumed solely
        // by the Desktop exporter, which still verifies size, SHA-256 and passive content.
        return StartValidatedApiRequestAsync(
            new OpenCodeApiRequestMetadata("GET", "/api/hub-documents/download?name=" + name, []),
            cancellationToken);
    }

    internal bool IsFamilySession(string sessionId) => _sessionFamily.IsFamilySession(sessionId);

    internal static OpenCodeApiStream CreateDocumentActionResponse(Task<int> status, Action cancel)
    {
        var channel = Channel.CreateBounded<byte[]>(1);
        channel.Writer.TryComplete();
        async Task<OpenCodeApiResponseMetadata> MetadataAsync() =>
            new(await status.ConfigureAwait(false), "", []);
        return new OpenCodeApiStream(0, MetadataAsync(), channel.Reader, status, cancel);
    }

    internal static OpenCodeApiStream CreateDocumentActionResponse(Task<(int Status, OpenCodeSavedDocument? Document)> outcome, Action cancel)
    {
        // A successful manual save reports the exact committed path back to the frame so the user
        // sees where the document actually landed (Documents redirection included). The path is
        // display-only feedback for the machine owner; bytes were already verified before commit.
        // Size and SHA-256 are the receipt-verified metadata of that exact copy, never a re-read.
        var channel = Channel.CreateBounded<byte[]>(1);
        async Task<OpenCodeApiResponseMetadata> MetadataAsync()
        {
            var result = await outcome.ConfigureAwait(false);
            if (result.Document is not { } document)
            {
                channel.Writer.TryComplete();
                return new OpenCodeApiResponseMetadata(result.Status, "", []);
            }

            var body = JsonSerializer.SerializeToUtf8Bytes(new { path = document.Path, size = document.Size, sha256 = document.Sha256 });
            channel.Writer.TryWrite(body);
            channel.Writer.TryComplete();
            return new OpenCodeApiResponseMetadata(result.Status, "",
                [new KeyValuePair<string, string>("content-type", "application/json; charset=utf-8")]);
        }

        return new OpenCodeApiStream(0, MetadataAsync(), channel.Reader, outcome, cancel);
    }

    private async ValueTask<OpenCodeApiStream> StartValidatedApiRequestAsync(
        OpenCodeApiRequestMetadata normalizedRequest, CancellationToken cancellationToken)
    {
        if (TryCreateProjectedApiResponse(normalizedRequest, out var projectedStream))
        {
            return projectedStream!;
        }

        var payload = OpenCodePipeBrokerProtocol.SerializeApiRequest(normalizedRequest);
        var isPrompt = _options.MaxApiRequestFrameBytes == OpenCodePipeBrokerOptions.DefaultApiRequestFrameBytes
            && OpenCodeApiPolicy.IsPromptPost(normalizedRequest.Method, normalizedRequest.Path);
        // Include the complete frame header in the prompt queue budget.
        if (payload.Length > (isPrompt ? PipeFrameCodec.MaxPromptFrameBytes - 9 : _options.MaxApiRequestFrameBytes))
        {
            throw new ArgumentOutOfRangeException(nameof(normalizedRequest), "The serialized API request exceeds the broker frame limit.");
        }

        await _apiLifecycleLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        ApiStreamState streamState;
        try
        {
            lock (_sync)
            {
                ThrowIfNotRunningNoLock();
                if (_apiStreams.Count >= _options.MaxActiveApiStreams)
                {
                    throw new InvalidOperationException("The broker already has the maximum number of active OpenCode API streams.");
                }

                if (_nextApiStreamId == uint.MaxValue)
                {
                    throw new InvalidOperationException("The API stream identifier space is exhausted; stream identifiers are never reused.");
                }

                var streamId = ++_nextApiStreamId;
                // `/api/event` is intentionally unbounded in time. Per-frame and channel
                // backpressure limits still apply; only the cumulative finite-response cap is lifted.
                var isInfiniteEventStream = normalizedRequest.Method == "GET" && normalizedRequest.Path.Split('?', 2)[0] == "/api/event";
                streamState = new ApiStreamState(streamId, _options.MaxApiResponseBufferedFrames, this, isInfiniteEventStream);
                _apiStreams.Add(streamId, streamState);
            }
        }
        finally
        {
            _apiLifecycleLock.Release();
        }

        var createSessionTracking = OpenCodeApiResponseProjection.BeginCreateSessionTracking(normalizedRequest, _sessionFamily);
        try
        {
            using var linkedCancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, _sessionCancellation.Token);
            var frame = new PipeFrame(PipeFrameType.Request, streamState.StreamId, payload) { IsPrompt = isPrompt };
            await _writePump.EnqueueAsync(frame, linkedCancellation.Token).ConfigureAwait(false);
        }
        catch
        {
            createSessionTracking?.Abandon();
            lock (_sync)
            {
                _apiStreams.Remove(streamState.StreamId);
            }

            streamState.CancelComplete();
            throw;
        }

        return OpenCodeApiResponseProjection.Decorate(
            streamState.PublicStream,
            normalizedRequest,
            _options,
            _sessionFamily,
            createSessionTracking,
            RevokeWebUses);
    }

    private void CancelApiStream(uint streamId)
    {
        ApiStreamState? streamState = null;
        var sendCancel = false;
        lock (_sync)
        {
            if (_apiStreams.Remove(streamId, out streamState))
            {
                TrackCanceledApiStreamNoLock(streamId);
                sendCancel = _state == OpenCodePipeBrokerState.Running;
            }
        }

        if (streamState is null)
        {
            return;
        }

        streamState.CancelComplete();
        if (sendCancel)
        {
            QueueFrame(new PipeFrame(PipeFrameType.Cancel, streamId, ReadOnlyMemory<byte>.Empty));
        }
    }

    private void HandleApiResponseFrame(PipeFrame frame)
    {
        if (frame.StreamId == 0)
        {
            throw new OpenCodePipeBrokerException("protocol-fatal", "An API response frame used control stream zero.");
        }

        OpenCodeApiResponseMetadata? responseStart = null;
        if (frame.Type == PipeFrameType.ResponseStart)
        {
            if (frame.Payload.Length > _options.MaxApiResponseMetadataBytes)
            {
                throw new OpenCodePipeBrokerException("malformed-input", "The ResponseStart metadata exceeds the broker limit.");
            }

            responseStart = OpenCodePipeBrokerProtocol.ParseApiResponseStart(frame.Payload);
            var headerError = ValidateHeaders(responseStart.Headers, allowDuplicateNames: true);
            if (headerError is not null || responseStart.StatusText.Any(IsInvalidHeaderValueCharacter))
            {
                throw new OpenCodePipeBrokerException("malformed-input", headerError ?? "The ResponseStart status text contains control characters.");
            }
        }

        ApiStreamState? streamState = null;
        byte[]? acceptedChunk = null;
        OpenCodePipeBrokerException? streamFailure = null;
        var completeStream = false;
        var drainOnly = false;
        lock (_sync)
        {
            if (TryDrainCanceledApiFrameNoLock(frame))
            {
                drainOnly = true;
            }
            else if (!_apiStreams.TryGetValue(frame.StreamId, out streamState))
            {
                if (_state == OpenCodePipeBrokerState.Shutdown)
                {
                    drainOnly = true;
                }
                else
                {
                    throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim sent {frame.Type} for unknown API stream {frame.StreamId}.");
                }
            }
            else if (frame.Type == PipeFrameType.ResponseStart)
            {
                if (streamState.ResponseStarted)
                {
                    throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim sent a duplicate ResponseStart for API stream {frame.StreamId}.");
                }

                streamState.ResponseStarted = true;
                streamState.Metadata = responseStart;
            }
            else if (frame.Type == PipeFrameType.ResponseData)
            {
                if (!streamState.ResponseStarted)
                {
                    throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim sent response data before ResponseStart for API stream {frame.StreamId}.");
                }

                if (frame.Payload.Length > _options.MaxApiResponseDataFrameBytes)
                {
                    streamFailure = new OpenCodePipeBrokerException("response-frame-too-large", "An API response data frame exceeds the broker frame limit.");
                }
                else if (!(streamState.ExemptFromCumulativeResponseBodyLimit && IsEventStreamMetadata(streamState.Metadata))
                    && streamState.ResponseBodyBytes + frame.Payload.Length > _options.MaxApiResponseBodyBytes)
                {
                    streamFailure = new OpenCodePipeBrokerException("response-too-large", "An API response body exceeds the broker byte limit.");
                }
                else
                {
                    acceptedChunk = PipeFramePayload.Materialize(frame.Payload);
                    if (!streamState.Body.Writer.TryWrite(acceptedChunk))
                    {
                        acceptedChunk = null;
                        streamFailure = new OpenCodePipeBrokerException("response-backpressure", "The API response body channel is full; the stream was cancelled because this protocol slice has no flow-control credits.");
                    }
                    else
                    {
                        streamState.ResponseBodyBytes += frame.Payload.Length;
                    }
                }

                if (streamFailure is not null)
                {
                    MoveApiStreamToCanceledNoLock(streamState);
                }
            }
            else
            {
                if (!frame.Payload.IsEmpty)
                {
                    throw new OpenCodePipeBrokerException("protocol-fatal", "The ResponseEnd frame must not have a payload.");
                }

                if (!streamState.ResponseStarted && streamState.Errors.Count == 0)
                {
                    throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim ended API stream {frame.StreamId} before ResponseStart without an error.");
                }

                _apiStreams.Remove(frame.StreamId);
                _writePump.ReleaseStream(PipeFrameWriteStreamNamespace.ControlAndApi, frame.StreamId);
                completeStream = true;
            }
        }

        if (drainOnly)
        {
            return;
        }

        if (streamState is null)
        {
            return;
        }

        if (frame.Type == PipeFrameType.ResponseStart && responseStart is not null)
        {
            streamState.ResponseStart.TrySetResult(responseStart);
            return;
        }

        if (streamFailure is not null)
        {
            streamState.Fail(streamFailure);
            QueueFrame(new PipeFrame(PipeFrameType.Cancel, frame.StreamId, ReadOnlyMemory<byte>.Empty));
            return;
        }

        if (completeStream)
        {
            if (streamState.Errors.Count > 0)
            {
                var firstError = streamState.Errors[0];
                streamState.Fail(new OpenCodePipeBrokerException(firstError.Code, firstError.Message));
            }
            else
            {
                streamState.CompleteSuccess();
            }
        }
    }

    private void HandleErrorFrame(PipeFrame frame)
    {
        var error = OpenCodePipeBrokerProtocol.ParseError(frame.Payload);
        if (frame.StreamId == 0)
        {
            throw new OpenCodePipeBrokerException(error.Code, error.Message);
        }

        ApiStreamState? failedStream = null;
        OpenCodePipeBrokerException? failure = null;
        lock (_sync)
        {
            if (TryDrainCanceledApiFrameNoLock(frame))
            {
                return;
            }

            if (!_apiStreams.TryGetValue(frame.StreamId, out var streamState))
            {
                if (_state == OpenCodePipeBrokerState.Shutdown)
                {
                    return;
                }

                throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim sent Error for unknown API stream {frame.StreamId}.");
            }

            streamState.Errors.Add(error);
            if (streamState.Errors.Count > _options.MaxApiErrorsPerStream)
            {
                failure = new OpenCodePipeBrokerException("too-many-errors", "The shim sent too many nonterminal API error frames for one stream.");
                MoveApiStreamToCanceledNoLock(streamState);
                failedStream = streamState;
            }
        }

        if (failedStream is not null && failure is not null)
        {
            failedStream.Fail(failure);
            QueueFrame(new PipeFrame(PipeFrameType.Cancel, frame.StreamId, ReadOnlyMemory<byte>.Empty));
        }
    }

    private bool TryDrainCanceledApiFrameNoLock(PipeFrame frame)
    {
        if (!_canceledApiStreams.TryGetValue(frame.StreamId, out var canceled))
        {
            return false;
        }

        canceled.Frames++;
        canceled.Bytes += frame.Payload.Length;
        if (canceled.Frames > _options.MaxPostCancelDrainFrames || canceled.Bytes > _options.MaxPostCancelDrainBytes)
        {
            throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim exceeded the post-cancel drain allowance for API stream {frame.StreamId}.");
        }

        if (frame.Type == PipeFrameType.ResponseEnd)
        {
            _canceledApiStreams.Remove(frame.StreamId);
            _writePump.ReleaseStream(PipeFrameWriteStreamNamespace.ControlAndApi, frame.StreamId);
        }

        return true;
    }

    private void MoveApiStreamToCanceledNoLock(ApiStreamState streamState)
    {
        _apiStreams.Remove(streamState.StreamId);
        TrackCanceledApiStreamNoLock(streamState.StreamId);
    }

    private void TrackCanceledApiStreamNoLock(uint streamId)
    {
        if (!_canceledApiStreams.ContainsKey(streamId))
        {
            _canceledApiStreamOrder.Enqueue(streamId);
        }

        _canceledApiStreams[streamId] = new CanceledApiStreamState();
        while (_canceledApiStreamOrder.Count > _options.MaxCanceledApiStreams)
        {
            var evicted = _canceledApiStreamOrder.Dequeue();
            _canceledApiStreams.Remove(evicted);
            _writePump.ReleaseStream(PipeFrameWriteStreamNamespace.ControlAndApi, evicted);
        }
    }

    private bool TryCreateProjectedApiResponse(OpenCodeApiRequestMetadata request, out OpenCodeApiStream? stream)
    {
        stream = null;
        if (request.Method != "GET")
        {
            return false;
        }

        var pathOnly = request.Path.Split('?', 2)[0];
        var isProjected = pathOnly is "/api/config" or "/api/vcs" or "/api/command" or "/api/integration"
            or "/api/mcp/resource" or "/api/reference" or "/api/skill" or "/api/shell" or "/api/form";
        if (!isProjected)
        {
            return false;
        }

        var directory = OpenCodeApiPolicy.NormalizeDirectory(_options.IsolatedWorkingDirectory);
        object bodyValue = pathOnly switch
        {
            "/api/config" => Array.Empty<object>(),
            "/api/vcs" => new
            {
                location = new { directory },
                data = new { branch = new { } },
            },
            "/api/mcp/resource" => new
            {
                location = new { directory },
                data = new
                {
                    resources = Array.Empty<object>(),
                    templates = Array.Empty<object>(),
                },
            },
            _ => new
            {
                location = new { directory },
                data = Array.Empty<object>(),
            },
        };
        var body = JsonSerializer.SerializeToUtf8Bytes(bodyValue);
        var channel = Channel.CreateUnbounded<byte[]>(new UnboundedChannelOptions
        {
            SingleReader = true,
            SingleWriter = true,
        });
        channel.Writer.TryWrite(body);
        channel.Writer.Complete();
        var metadata = new OpenCodeApiResponseMetadata(
            200,
            "OK",
            [new KeyValuePair<string, string>("content-type", "application/json")]);
        stream = new OpenCodeApiStream(
            0,
            Task.FromResult(metadata),
            channel.Reader,
            Task.CompletedTask,
            static () => { });
        return true;
    }

    private OpenCodeApiRequestMetadata ValidateAndNormalizeApiRequest(OpenCodeApiRequestMetadata request)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (!IsValidToken(request.Method) || request.Method.Length > 64)
        {
            throw new ArgumentException("The API method must be a valid HTTP token.", nameof(request));
        }

        if (string.IsNullOrEmpty(request.Path)
            || !request.Path.StartsWith("/", StringComparison.Ordinal)
            || request.Path.Any(ch => char.IsControl(ch) || char.IsWhiteSpace(ch) || ch == '#')
            || Encoding.UTF8.GetByteCount(request.Path) > _options.MaxApiPathBytes)
        {
            throw new ArgumentException("The API path must be an absolute request path and query without whitespace, controls, or a fragment.", nameof(request));
        }

        if (request.Headers is null)
        {
            throw new ArgumentException("The API headers collection is required.", nameof(request));
        }

        var body = request.Body?.ToArray();
        if (!OpenCodeApiPolicy.TryValidate(
            request.Method,
            request.Path,
            request.Headers,
            body,
            _options.IsolatedWorkingDirectory,
            _options.ApiPolicy,
            out var validated,
            out var rejection))
        {
            throw new ArgumentException(rejection?.Message ?? "The API request is outside the broker policy.", nameof(request));
        }

        if (validated!.Kind == OpenCodeValidatedEndpointKind.Prompt)
        {
            _uploadProvenance.ValidatePromptFiles(validated.SessionId, validated.Request.Body, _options.IsolatedWorkingDirectory);
        }
        else
        {
            _uploadProvenance.TrackBrokeredUpload(validated.Request);
        }

        return validated.Request;
    }

    private string? ValidateHeaders(IReadOnlyList<KeyValuePair<string, string>> headers, bool allowDuplicateNames)
    {
        if (headers.Count > _options.MaxHeaderCount)
        {
            return "The header count exceeds the broker limit.";
        }

        var totalBytes = 0;
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var header in headers)
        {
            if (!IsValidToken(header.Key) || Encoding.UTF8.GetByteCount(header.Key) > _options.MaxHeaderNameBytes)
            {
                return "A header name is invalid or exceeds the broker limit.";
            }

            if (header.Value is null || header.Value.Any(IsInvalidHeaderValueCharacter) || Encoding.UTF8.GetByteCount(header.Value) > _options.MaxHeaderValueBytes)
            {
                return "A header value is invalid or exceeds the broker limit.";
            }

            totalBytes += Encoding.UTF8.GetByteCount(header.Key) + Encoding.UTF8.GetByteCount(header.Value);
            if (totalBytes > _options.MaxHeaderTotalBytes)
            {
                return "The total header size exceeds the broker limit.";
            }

            if (!allowDuplicateNames && !names.Add(header.Key))
            {
                return "Duplicate API request header names cannot be represented in the protocol v2 JSON object shape.";
            }
        }

        return null;
    }

    private static bool IsValidToken(string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return false;
        }

        foreach (var character in value)
        {
            var isTokenCharacter = char.IsAsciiLetterOrDigit(character)
                || character is '!' or '#' or '$' or '%' or '&' or '\'' or '*' or '+' or '-' or '.' or '^' or '_' or '`' or '|' or '~';
            if (!isTokenCharacter)
            {
                return false;
            }
        }

        return true;
    }

    private static bool IsInvalidHeaderValueCharacter(char character)
    {
        return char.IsControl(character) && character != '\t';
    }

    private static bool IsEventStreamMetadata(OpenCodeApiResponseMetadata? metadata)
    {
        return metadata is not null
            && metadata.Status is >= 200 and < 300
            && metadata.Headers.Any(header =>
                string.Equals(header.Key, "content-type", StringComparison.OrdinalIgnoreCase)
                && header.Value.Contains("text/event-stream", StringComparison.OrdinalIgnoreCase));
    }

    private sealed class ApiStreamState
    {
        public ApiStreamState(uint streamId, int bodyChannelCapacity, OpenCodePipeBroker owner, bool exemptFromCumulativeResponseBodyLimit)
        {
            StreamId = streamId;
            ExemptFromCumulativeResponseBodyLimit = exemptFromCumulativeResponseBodyLimit;
            Body = Channel.CreateBounded<byte[]>(new BoundedChannelOptions(bodyChannelCapacity)
            {
                SingleWriter = true,
                SingleReader = false,
                FullMode = BoundedChannelFullMode.Wait,
            });
            PublicStream = new OpenCodeApiStream(
                streamId,
                ResponseStart.Task,
                Body.Reader,
                Completion.Task,
                () => owner.CancelApiStream(streamId));
        }

        public uint StreamId { get; }
        public OpenCodeApiStream PublicStream { get; }
        public TaskCompletionSource<OpenCodeApiResponseMetadata> ResponseStart { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Channel<byte[]> Body { get; }
        public TaskCompletionSource Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool ResponseStarted { get; set; }
        public OpenCodeApiResponseMetadata? Metadata { get; set; }
        public bool ExemptFromCumulativeResponseBodyLimit { get; }
        public long ResponseBodyBytes { get; set; }
        public List<OpenCodePipeErrorInfo> Errors { get; } = [];

        public void CompleteSuccess()
        {
            Body.Writer.TryComplete();
            Completion.TrySetResult();
        }

        public void Fail(Exception exception)
        {
            ResponseStart.TrySetException(exception);
            Body.Writer.TryComplete(exception);
            Completion.TrySetException(exception);
        }

        public void CancelComplete()
        {
            var exception = new OperationCanceledException("The OpenCode API stream was cancelled.");
            ResponseStart.TrySetCanceled();
            Body.Writer.TryComplete(exception);
            Completion.TrySetCanceled();
        }
    }

    private sealed class CanceledApiStreamState
    {
        public int Frames { get; set; }
        public long Bytes { get; set; }
    }
}
