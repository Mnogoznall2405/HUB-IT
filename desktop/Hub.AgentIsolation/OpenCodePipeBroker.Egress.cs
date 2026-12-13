using System.Text;

namespace Hub.AgentIsolation;

public sealed partial class OpenCodePipeBroker
{
    private void HandleEgressRequestStart(PipeFrame frame)
    {
        if (frame.StreamId == 0)
        {
            throw new OpenCodePipeBrokerException("protocol-fatal", "An egress request stream used control stream zero.");
        }

        OpenCodeEgressRequestStartWire? wire = null;
        string? denialCode = null;
        string? denialMessage = null;
        if (frame.Payload.Length > _options.MaxEgressMetadataBytes)
        {
            denialCode = "metadata-too-large";
            denialMessage = "The egress request metadata exceeds the broker limit.";
        }
        else
        {
            wire = OpenCodePipeBrokerProtocol.ParseEgressRequestStart(frame.Payload);
        }

        OpenCodeEgressRequestMetadata? metadata = null;
        var redirect = EgressRedirectMode.Never;
        TimeSpan? requestedTimeout = null;
        var bodyAllowed = false;
        if (wire is not null)
        {
            (denialCode, denialMessage) = ValidateEgressRequestStart(
                wire,
                out metadata,
                out redirect,
                out requestedTimeout,
                out bodyAllowed);
        }

        EgressStreamState streamState;
        lock (_sync)
        {
            if (_state == OpenCodePipeBrokerState.Shutdown)
            {
                return;
            }

            if (frame.StreamId <= _lastEgressStreamId || _egressStreams.ContainsKey(frame.StreamId))
            {
                throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim reused or regressed egress stream id {frame.StreamId}.");
            }

            _lastEgressStreamId = frame.StreamId;

            var drainingCount = 0;
            var activeCount = 0;
            foreach (var existing in _egressStreams.Values)
            {
                if (existing.Draining)
                {
                    drainingCount++;
                }
                else
                {
                    activeCount++;
                }
            }

            if (drainingCount >= _options.MaxDrainingEgressStreams
                || _egressStreams.Count >= checked(_options.MaxActiveEgressStreams + _options.MaxDrainingEgressStreams))
            {
                throw new OpenCodePipeBrokerException("protocol-fatal", "The shim opened more draining egress streams than the broker can supervise.");
            }

            if (denialCode is null && activeCount >= _options.MaxActiveEgressStreams)
            {
                denialCode = "active-limit";
                denialMessage = "The broker already has the maximum number of active egress streams.";
            }

            streamState = new EgressStreamState(
                frame.StreamId,
                metadata,
                redirect,
                requestedTimeout,
                requestedTimeout ?? _options.MaxEgressRequestedTimeout,
                bodyAllowed,
                _options.MaxEgressRequestBodyBytes);
            if (denialCode is not null)
            {
                _bufferedEgressBodyBytes -= streamState.MarkDraining();
                streamState.TerminalErrorQueued = true;
            }

            _egressStreams.Add(frame.StreamId, streamState);
        }

        ArmEgressLifetime(streamState);
        if (denialCode is not null)
        {
            QueueEgressError(frame.StreamId, denialCode, denialMessage ?? "The egress request was rejected.");
        }
        else
        {
            StartEgressPolicyEvaluation(streamState);
        }
    }

    private void HandleEgressRequestData(PipeFrame frame)
    {
        if (frame.StreamId == 0)
        {
            throw new OpenCodePipeBrokerException("protocol-fatal", "Egress request data used control stream zero.");
        }

        string? errorCode = null;
        string? errorMessage = null;
        lock (_sync)
        {
            if (!_egressStreams.TryGetValue(frame.StreamId, out var streamState))
            {
                if (_state == OpenCodePipeBrokerState.Shutdown)
                {
                    return;
                }

                throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim sent egress data for unknown stream {frame.StreamId}.");
            }

            if (streamState.EndReceived || streamState.ExecutionStarted)
            {
                throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim sent egress data after the end of stream {frame.StreamId}.");
            }

            if (streamState.Draining)
            {
                AddEgressDrainBytesNoLock(streamState, frame.Payload.Length);
                return;
            }

            if (!streamState.BodyAllowed)
            {
                throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim sent a body chunk for egress stream {frame.StreamId}, whose body mode is none.");
            }

            if (frame.Payload.Length > _options.MaxEgressRequestDataFrameBytes)
            {
                errorCode = "frame-too-large";
                errorMessage = "An egress request data frame exceeds the broker frame limit.";
            }
            else if (streamState.BodyBytes + frame.Payload.Length > streamState.RequestBodyCapBytes)
            {
                errorCode = "request-too-large";
                errorMessage = "The egress request body exceeds the effective broker or permit byte limit.";
            }
            else if (streamState.BodySegments is not null)
            {
                var accountingBytes = checked((frame.Payload.Length * 2) + SegmentAccountingOverheadBytes);
                if (_bufferedEgressBodyBytes + accountingBytes > _options.MaxTotalEgressBufferedBodyBytes)
                {
                    errorCode = "aggregate-body-limit";
                    errorMessage = "The aggregate buffered egress body memory exceeds the broker limit.";
                }
                else
                {
                    streamState.BodySegments.Add(frame.Payload);
                    streamState.BodyBytes += frame.Payload.Length;
                    streamState.AccountingBytes += accountingBytes;
                    _bufferedEgressBodyBytes += accountingBytes;
                }
            }

            if (errorCode is not null)
            {
                _bufferedEgressBodyBytes -= streamState.MarkDraining();
                streamState.TerminalErrorQueued = true;
                AddEgressDrainBytesNoLock(streamState, frame.Payload.Length);
            }
        }

        if (errorCode is not null)
        {
            QueueEgressError(frame.StreamId, errorCode, errorMessage ?? "The egress request body was rejected.");
        }
    }

    private void HandleEgressRequestEnd(PipeFrame frame)
    {
        if (frame.StreamId == 0)
        {
            throw new OpenCodePipeBrokerException("protocol-fatal", "An egress request end used control stream zero.");
        }

        if (!frame.Payload.IsEmpty)
        {
            throw new OpenCodePipeBrokerException("protocol-fatal", "The EgressRequestEnd frame must not have a payload.");
        }

        EgressStreamState? executionState = null;
        EgressStreamState? abandonedState = null;
        lock (_sync)
        {
            if (!_egressStreams.TryGetValue(frame.StreamId, out var streamState))
            {
                if (_state == OpenCodePipeBrokerState.Shutdown)
                {
                    return;
                }

                throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim sent EgressRequestEnd for unknown stream {frame.StreamId}.");
            }

            if (streamState.EndReceived || streamState.ExecutionStarted)
            {
                throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim sent a duplicate EgressRequestEnd for stream {frame.StreamId}.");
            }

            streamState.EndReceived = true;
            if (streamState.Draining || streamState.Canceled)
            {
                _egressStreams.Remove(frame.StreamId);
                _writePump.ReleaseStream(PipeFrameWriteStreamNamespace.Egress, frame.StreamId);
                abandonedState = streamState;
            }
            else
            {
                if (streamState.Metadata is null)
                {
                    throw new OpenCodePipeBrokerException("protocol-fatal", $"The valid egress stream {frame.StreamId} has no parsed metadata.");
                }

                streamState.ExecutionStarted = true;
                streamState.FinalBody = streamState.BodyAllowed ? streamState.AssembleFinalBody() : null;
                streamState.BodySegments = null;
                streamState.BodyBytes = 0;
                executionState = streamState;
            }
        }

        if (abandonedState is not null)
        {
            abandonedState.CancelExecution();
            return;
        }

        if (executionState is not null)
        {
            _ = Task.Run(() => ExecuteEgressRequestAsync(executionState));
        }
    }

    private void HandleEgressCancel(PipeFrame frame)
    {
        if (frame.StreamId == 0)
        {
            throw new OpenCodePipeBrokerException("protocol-fatal", "The EgressCancel frame used control stream zero.");
        }

        if (!frame.Payload.IsEmpty)
        {
            throw new OpenCodePipeBrokerException("protocol-fatal", "The EgressCancel frame must not have a payload.");
        }

        EgressStreamState? streamState;
        lock (_sync)
        {
            if (!_egressStreams.TryGetValue(frame.StreamId, out streamState))
            {
                return;
            }

            streamState.Canceled = true;
            streamState.ExplicitlyCanceled = true;
            if (!streamState.ExecutionStarted)
            {
                _bufferedEgressBodyBytes -= streamState.MarkDraining();
            }
        }

        streamState.CancelExecution();
    }

    private void StartEgressPolicyEvaluation(EgressStreamState streamState)
    {
        streamState.PolicyTask = Task.Run(() => EvaluateEgressPolicyAsync(streamState));
    }

    private async Task EvaluateEgressPolicyAsync(EgressStreamState streamState)
    {
        OpenCodeEgressDecision? decision = null;
        Exception? policyFailure = null;
        try
        {
            var metadata = streamState.Metadata ?? throw new InvalidOperationException("The egress policy state has no metadata.");
            decision = await _egressPolicy.EvaluateAsync(WithoutWebPermissionHeader(metadata),
                streamState.Cancellation.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (streamState.Cancellation.IsCancellationRequested)
        {
            return;
        }
        catch (Exception exception)
        {
            policyFailure = exception;
        }

        CompleteEgressPolicyEvaluation(streamState, decision, policyFailure);
    }

    private void CompleteEgressPolicyEvaluation(
        EgressStreamState streamState,
        OpenCodeEgressDecision? decision,
        Exception? policyFailure)
    {
        string? errorCode = null;
        string? errorMessage = null;
        TimeSpan? deadlineToApply = null;
        lock (_sync)
        {
            if (!_egressStreams.ContainsKey(streamState.StreamId)
                || streamState.Canceled
                || streamState.TerminalErrorQueued)
            {
                return;
            }

            streamState.PolicyCompleted = true;
            streamState.PolicyDecision = decision;
            streamState.PolicyFailure = policyFailure;
            if (policyFailure is not null)
            {
                errorCode = "policy";
                errorMessage = "The egress policy could not be evaluated.";
            }
            else if (decision is null || !decision.IsAllowed)
            {
                errorCode = decision?.DenyCode ?? "denied";
                errorMessage = "The egress request was denied by policy.";
            }
            else if (!IsValidPermit(decision.Permit))
            {
                errorCode = "policy-invalid";
                errorMessage = "The egress policy returned an invalid permit.";
            }
            else
            {
                var permit = decision.Permit!;
                if (streamState.RequestedTimeout is { } timeout && timeout < permit.TotalTimeout)
                {
                    permit = permit with { TotalTimeout = timeout };
                }

                streamState.Permit = permit;
                deadlineToApply = permit.TotalTimeout;
                streamState.RequestBodyCapBytes = Math.Min(streamState.RequestBodyCapBytes, permit.MaxRequestBodyBytes);
                if (streamState.BodyBytes > streamState.RequestBodyCapBytes)
                {
                    errorCode = "request-too-large";
                    errorMessage = "The egress request body exceeds the effective broker or permit byte limit.";
                }
            }

            if (errorCode is not null)
            {
                streamState.TerminalErrorQueued = true;
                _bufferedEgressBodyBytes -= streamState.MarkDraining();
            }
        }

        if (deadlineToApply is { } deadline)
        {
            streamState.ApplyDeadline(deadline);
        }

        if (errorCode is not null)
        {
            QueueEgressError(streamState.StreamId, errorCode, errorMessage ?? "The egress request was rejected.");
        }
    }

    private async Task ExecuteEgressRequestAsync(EgressStreamState streamState)
    {
        try
        {
            if (streamState.PolicyTask is not null)
            {
                await streamState.PolicyTask.ConfigureAwait(false);
            }

            if (streamState.TerminalErrorQueued)
            {
                return;
            }

            if (streamState.Cancellation.IsCancellationRequested)
            {
                await ReportEgressDeadlineAsync(streamState).ConfigureAwait(false);
                return;
            }

            var metadata = streamState.Metadata ?? throw new InvalidOperationException("The egress execution state has no metadata.");
            if (streamState.PolicyFailure is not null || streamState.PolicyDecision is null || !streamState.PolicyDecision.IsAllowed)
            {
                return;
            }

            if (!IsValidPermit(streamState.PolicyDecision.Permit) || streamState.Permit is null)
            {
                await WriteEgressErrorAsync(streamState, "policy-invalid", "The egress policy returned an invalid permit.").ConfigureAwait(false);
                return;
            }

            if (streamState.Redirect != EgressRedirectMode.Never)
            {
                await WriteEgressErrorAsync(streamState, "redirect-not-supported", "This broker slice supports only redirect mode 'never'.").ConfigureAwait(false);
                return;
            }

            if (streamState.FinalBody is not null && streamState.FinalBody.LongLength > streamState.Permit.MaxRequestBodyBytes)
            {
                await WriteEgressErrorAsync(streamState, "request-too-large", "The egress request body exceeds the policy limit.").ConfigureAwait(false);
                return;
            }

            var permit = streamState.Permit;
            var search = _options.WebSearchEndpoint is { } endpoint && metadata.Url.AbsoluteUri == endpoint.AbsoluteUri;
            var fetch = metadata.Method.Equals("GET", StringComparison.OrdinalIgnoreCase)
                && permit.NetworkScope == OpenCodeEgressNetworkScope.PublicInternetOnly && _options.EnableWebfetch;
            var ids = metadata.Headers.Where(pair => pair.Key.Equals(OpenCodeWebPermission.EgressHeader, StringComparison.OrdinalIgnoreCase)).ToArray();
            var authorizationRequest = WithoutWebPermissionHeader(metadata);
            string? webPermissionRequestId = null;
            if (search || fetch)
            {
                var target = search ? OpenCodeWebPermission.ReadSearchQuery(streamState.FinalBody) : metadata.Url.AbsoluteUri;
                if (ids.Length != 1 || fetch && streamState.FinalBody is not null
                    || !await TryConsumeWebUseAsync(ids[0].Value, search ? "websearch" : "webfetch",
                        target, streamState.Cancellation.Token).ConfigureAwait(false))
                {
                    await WriteEgressErrorAsync(streamState, "web-approval-required", "A fresh approval for this web request is required.").ConfigureAwait(false);
                    return;
                }

                webPermissionRequestId = ids[0].Value;

                // Do not let an otherwise approved URL carry user or model data in request headers.
                metadata = metadata with { Headers = [] };
            }
            else if (ids.Length != 0)
            {
                await WriteEgressErrorAsync(streamState, "web-approval-required", "The web approval does not authorize this destination.").ConfigureAwait(false);
                return;
            }

            string? webOperationId = null;
            if (_egressPolicy is IOpenCodeEgressExecutionAuthorization executionAuthorization)
            {
                var authorizedDecision = await executionAuthorization.AuthorizeExecutionAsync(
                    authorizationRequest,
                    streamState.PolicyDecision,
                    streamState.Cancellation.Token,
                    webPermissionRequestId).ConfigureAwait(false);
                if (authorizedDecision is null || !authorizedDecision.IsAllowed)
                {
                    await WriteEgressErrorAsync(
                        streamState,
                        authorizedDecision?.DenyCode ?? "denied",
                        "The egress request was denied by policy.").ConfigureAwait(false);
                    return;
                }

                if (!IsValidPermit(authorizedDecision.Permit))
                {
                    await WriteEgressErrorAsync(streamState, "policy-invalid", "The egress policy returned an invalid permit.").ConfigureAwait(false);
                    return;
                }

                if (streamState.FinalBody is not null && streamState.FinalBody.LongLength > authorizedDecision.Permit!.MaxRequestBodyBytes)
                {
                    await WriteEgressErrorAsync(streamState, "request-too-large", "The egress request body exceeds the policy limit.").ConfigureAwait(false);
                    return;
                }

                permit = authorizedDecision.Permit!;
                webOperationId = authorizedDecision.WebOperationId;
            }

            if (search || fetch)
            {
                var headers = permit.InjectedHeaders.ToDictionary(pair => pair.Key, pair => pair.Value, StringComparer.OrdinalIgnoreCase);
                headers["user-agent"] = "HUB-IT-Assistant/1.0";
                headers["accept"] = search ? "application/json, text/event-stream" : "text/html, text/markdown, text/plain";
                if (search)
                    headers["content-type"] = "application/json";
                permit = permit with { InjectedHeaders = headers };
            }

            if (_options.BindMailIntentAsync is { } bindMail && permit.InjectedHeaders.ContainsKey("x-hub-mail-client"))
            {
                permit = await bindMail(metadata, permit, streamState.FinalBody, streamState.Cancellation.Token).ConfigureAwait(false);
            }

            var execution = new OpenCodeEgressExecutionRequest(metadata, permit, streamState.FinalBody, webOperationId);
            await _egressExecutor.ExecuteAsync(
                streamState.StreamId,
                execution,
                streamState.Cancellation.Token,
                () => ReportEgressDeadlineAsync(streamState)).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (streamState.Cancellation.IsCancellationRequested)
        {
        }
        catch (Exception exception)
        {
            if (!streamState.Cancellation.IsCancellationRequested)
            {
                await WriteEgressErrorAsync(streamState, "broker-error", "The broker failed before executing the egress request.").ConfigureAwait(false);
                if (!IsStopping())
                {
                    FaultSession(
                        new OpenCodePipeBrokerException("egress-execution-failed", "An egress execution fault escaped its controlled error path.", exception),
                        terminatePeer: false);
                }
            }
        }
        finally
        {
            lock (_sync)
            {
                _egressStreams.Remove(streamState.StreamId);
                _bufferedEgressBodyBytes -= streamState.AccountingBytes;
                streamState.AccountingBytes = 0;
                _writePump.ReleaseStream(PipeFrameWriteStreamNamespace.Egress, streamState.StreamId);
            }

            streamState.DisposeCancellation();
        }
    }

    private static OpenCodeEgressRequestMetadata WithoutWebPermissionHeader(OpenCodeEgressRequestMetadata metadata) =>
        metadata with { Headers = metadata.Headers.Where(pair => !pair.Key.Equals(OpenCodeWebPermission.EgressHeader, StringComparison.OrdinalIgnoreCase)).ToArray() };

    private void ArmEgressLifetime(EgressStreamState streamState)
    {
        streamState.CancellationRegistration = streamState.Cancellation.Token.Register(
            static state =>
            {
                var (broker, stream) = ((OpenCodePipeBroker Broker, EgressStreamState Stream))state!;
                broker.HandleEgressLifetimeExpired(stream);
            },
            (this, streamState));
        streamState.StartLifetime();
    }

    private void HandleEgressLifetimeExpired(EgressStreamState streamState)
    {
        var queueTimeout = false;
        var releaseWithoutError = false;
        lock (_sync)
        {
            if (!_egressStreams.TryGetValue(streamState.StreamId, out var current)
                || !ReferenceEquals(current, streamState))
            {
                return;
            }

            streamState.Canceled = true;
            if (!streamState.ExecutionStarted && !streamState.TerminalErrorQueued)
            {
                // Keep the logical stream registration until the peer's end frame arrives.
                // Dropping it here makes a valid late end indistinguishable from a protocol
                // violation and needlessly kills the runtime on slow/aborted uploads.
                _bufferedEgressBodyBytes -= streamState.MarkDraining();
                streamState.TerminalErrorQueued = true;
                if (streamState.ExplicitlyCanceled)
                {
                    releaseWithoutError = true;
                }
                else
                {
                    queueTimeout = true;
                }
            }
        }

        if (releaseWithoutError)
        {
            _writePump.ReleaseStream(PipeFrameWriteStreamNamespace.Egress, streamState.StreamId);
            return;
        }

        if (queueTimeout)
        {
            QueueEgressErrorAndRelease(streamState.StreamId, "timeout", "The egress request exceeded its end-to-end lifetime allowance.");
        }
    }

    private void QueueEgressErrorAndRelease(uint streamId, string code, string message)
    {
        _ = Task.Run(async () =>
        {
            try
            {
                using var timeout = new CancellationTokenSource(_options.ControlWriteTimeout);
                var receipt = await _writePump.EnqueueAsync(
                    new PipeFrame(PipeFrameType.EgressError, streamId, OpenCodePipeBrokerProtocol.SerializeError(code, message)),
                    timeout.Token).ConfigureAwait(false);
                await receipt.Completion.WaitAsync(timeout.Token).ConfigureAwait(false);
            }
            catch (Exception exception)
            {
                if (!IsStopping())
                {
                    FaultSession(
                        new OpenCodePipeBrokerException("write-failed", "An egress lifetime error frame could not be written.", exception),
                        terminatePeer: false);
                }
            }
            finally
            {
                _writePump.ReleaseStream(PipeFrameWriteStreamNamespace.Egress, streamId);
            }
        });
    }

    private async Task ReportEgressDeadlineAsync(EgressStreamState streamState)
    {
        lock (_sync)
        {
            if (streamState.ExplicitlyCanceled
                || _state is OpenCodePipeBrokerState.Shutdown or OpenCodePipeBrokerState.Faulted or OpenCodePipeBrokerState.Disposed)
            {
                return;
            }
        }

        // The request token has expired; use a separate bounded token for the terminal frame.
        using var timeout = new CancellationTokenSource(_options.ControlWriteTimeout);
        var receipt = await _writePump.EnqueueAsync(
            new PipeFrame(
                PipeFrameType.EgressError,
                streamState.StreamId,
                OpenCodePipeBrokerProtocol.SerializeError("timeout", "The egress request exceeded its end-to-end lifetime allowance.")),
            timeout.Token).ConfigureAwait(false);
        await receipt.Completion.WaitAsync(timeout.Token).ConfigureAwait(false);
    }

    private static bool IsValidPermit(OpenCodeEgressPermit? permit)
    {
        return permit is not null
            && permit.MaxRequestBodyBytes >= 0
            && permit.MaxResponseBodyBytes >= 0
            && permit.TotalTimeout > TimeSpan.Zero
            && permit.InjectedHeaders is not null
            && permit.AllowedRequestHeaders is not null
            && Enum.IsDefined(permit.NetworkScope);
    }

    private (string? Code, string? Message) ValidateEgressRequestStart(
        OpenCodeEgressRequestStartWire wire,
        out OpenCodeEgressRequestMetadata? metadata,
        out EgressRedirectMode redirect,
        out TimeSpan? requestedTimeout,
        out bool bodyAllowed)
    {
        metadata = null;
        redirect = EgressRedirectMode.Never;
        requestedTimeout = null;
        bodyAllowed = false;

        if (!IsValidToken(wire.Method) || wire.Method.Length > 64)
        {
            return ("invalid-method", "The egress method is not a valid HTTP token.");
        }

        if (Encoding.UTF8.GetByteCount(wire.Url) > _options.MaxEgressUrlBytes
            || !Uri.TryCreate(wire.Url, UriKind.Absolute, out var url))
        {
            return ("invalid-url", "The egress URL is not an absolute URL within the broker size limit.");
        }

        redirect = wire.Redirect.ToLowerInvariant() switch
        {
            "never" => EgressRedirectMode.Never,
            "follow" => EgressRedirectMode.Follow,
            "manual" => EgressRedirectMode.Manual,
            "error" => EgressRedirectMode.Error,
            _ => (EgressRedirectMode)(-1),
        };
        if (!Enum.IsDefined(redirect))
        {
            return ("invalid-redirect", "The egress redirect mode is not recognized.");
        }

        if (redirect != EgressRedirectMode.Never)
        {
            return ("redirect-not-supported", "This broker slice supports only redirect mode 'never'.");
        }

        if (wire.TimeoutMilliseconds <= 0 || wire.TimeoutMilliseconds > _options.MaxEgressRequestedTimeout.TotalMilliseconds)
        {
            return ("invalid-timeout", "The egress timeout is outside the broker bounds.");
        }

        requestedTimeout = TimeSpan.FromMilliseconds(wire.TimeoutMilliseconds);
        var headerError = ValidateHeaders(wire.Headers, allowDuplicateNames: true);
        if (headerError is not null)
        {
            return ("invalid-headers", headerError);
        }

        bodyAllowed = wire.BodyMode.ToLowerInvariant() switch
        {
            "none" => false,
            "buffered" => true,
            _ => false,
        };
        if (!bodyAllowed && !string.Equals(wire.BodyMode, "none", StringComparison.OrdinalIgnoreCase))
        {
            return string.Equals(wire.BodyMode, "stream", StringComparison.OrdinalIgnoreCase) || string.Equals(wire.BodyMode, "chunked", StringComparison.OrdinalIgnoreCase)
                ? ("body-mode-not-supported", "Streaming egress upload modes require flow-control credits and are not supported by this broker slice.")
                : ("invalid-body-mode", "The egress body mode is not recognized.");
        }

        metadata = new OpenCodeEgressRequestMetadata(wire.Method, url, wire.Headers.ToArray());
        return (null, null);
    }

    private void AddEgressDrainBytesNoLock(EgressStreamState streamState, int bytes)
    {
        streamState.DrainedBytes += bytes;
        if (streamState.DrainedBytes > _options.MaxEgressDrainBytes)
        {
            throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim exceeded the egress drain allowance for stream {streamState.StreamId}.");
        }
    }

    private void QueueEgressError(uint streamId, string code, string message)
    {
        QueueFrame(new PipeFrame(PipeFrameType.EgressError, streamId, OpenCodePipeBrokerProtocol.SerializeError(code, message)));
    }

    private async Task WriteEgressErrorAsync(EgressStreamState streamState, string code, string message)
    {
        try
        {
            var payload = OpenCodePipeBrokerProtocol.SerializeError(code, message);
            var receipt = await _writePump.EnqueueAsync(
                new PipeFrame(PipeFrameType.EgressError, streamState.StreamId, payload),
                streamState.Cancellation.Token).ConfigureAwait(false);
            await receipt.Completion.ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (streamState.Cancellation.IsCancellationRequested)
        {
        }
        catch (Exception exception)
        {
            if (!IsStopping())
            {
                FaultSession(
                    new OpenCodePipeBrokerException("write-failed", "An egress error frame could not be written.", exception),
                    terminatePeer: false);
            }
        }
    }

    private enum EgressRedirectMode
    {
        Never = 0,
        Follow = 1,
        Manual = 2,
        Error = 3,
    }

    // Per-segment fixed accounting overhead: the byte[] object header (~24 bytes on x64),
    // the 16-byte ReadOnlyMemory struct in the list slot, and amortized List backing-array
    // growth. Measured real cost of a small retained frame is 66-82 bytes; 128 is a
    // conservative bound. Applied to every segment including empty ones, so zero-length
    // frames can no longer grow the segment list unaccounted. The payload bytes themselves
    // are accounted twice (2 * payload.Length): at final assembly the retained segments and
    // the assembled body array coexist momentarily, so the aggregate reservation must cover
    // both copies before the segments are dropped.
    private const long SegmentAccountingOverheadBytes = 128;

    private sealed class EgressStreamState
    {
        public EgressStreamState(
            uint streamId,
            OpenCodeEgressRequestMetadata? metadata,
            EgressRedirectMode redirect,
            TimeSpan? requestedTimeout,
            TimeSpan initialLifetime,
            bool bodyAllowed,
            long requestBodyCapBytes)
        {
            StreamId = streamId;
            Metadata = metadata;
            Redirect = redirect;
            RequestedTimeout = requestedTimeout;
            InitialLifetime = initialLifetime;
            BodyAllowed = bodyAllowed;
            RequestBodyCapBytes = requestBodyCapBytes;
            BodySegments = bodyAllowed ? new List<ReadOnlyMemory<byte>>() : null;
            CreatedAt = DateTimeOffset.UtcNow;
            Deadline = CreatedAt + initialLifetime;
        }

        public byte[] AssembleFinalBody()
        {
            // Exactly one copy per byte, into an exact-size array: segments are the original pipe
            // frame payloads retained zero-copy, so the only materialization is this final assembly.
            if (BodySegments is null || BodySegments.Count == 0 || BodyBytes == 0)
            {
                return [];
            }

            var body = new byte[checked((int)BodyBytes)];
            var offset = 0L;
            foreach (var segment in BodySegments)
            {
                segment.Span.CopyTo(body.AsSpan((int)offset));
                offset += segment.Length;
            }

            if (offset != BodyBytes)
            {
                throw new OpenCodePipeBrokerException("protocol-fatal", "The egress body segments diverged from the accounted byte count.");
            }

            return body;
        }

        public uint StreamId { get; }
        public OpenCodeEgressRequestMetadata? Metadata { get; }
        public EgressRedirectMode Redirect { get; }
        public TimeSpan? RequestedTimeout { get; }
        public TimeSpan InitialLifetime { get; }
        public DateTimeOffset CreatedAt { get; }
        public DateTimeOffset Deadline { get; private set; }
        public bool BodyAllowed { get; }
        public List<ReadOnlyMemory<byte>>? BodySegments { get; set; }
        public long BodyBytes { get; set; }
        public long AccountingBytes { get; set; }
        public long RequestBodyCapBytes { get; set; }
        public long DrainedBytes { get; set; }
        public bool Draining { get; private set; }
        public bool Canceled { get; set; }
        public bool ExplicitlyCanceled { get; set; }
        public bool EndReceived { get; set; }
        public bool ExecutionStarted { get; set; }
        public byte[]? FinalBody { get; set; }
        public Task? PolicyTask { get; set; }
        public bool PolicyCompleted { get; set; }
        public OpenCodeEgressDecision? PolicyDecision { get; set; }
        public Exception? PolicyFailure { get; set; }
        public OpenCodeEgressPermit? Permit { get; set; }
        public bool TerminalErrorQueued { get; set; }
        public CancellationTokenSource Cancellation { get; } = new();
        public CancellationTokenRegistration CancellationRegistration { get; set; }

        public void StartLifetime()
        {
            var elapsed = DateTimeOffset.UtcNow - CreatedAt;
            var remaining = InitialLifetime - elapsed;
            if (remaining <= TimeSpan.Zero)
            {
                Cancellation.Cancel();
                return;
            }

            Cancellation.CancelAfter(remaining);
        }

        public void ApplyDeadline(TimeSpan timeout)
        {
            var candidateDeadline = CreatedAt + timeout;
            if (candidateDeadline >= Deadline)
            {
                return;
            }

            Deadline = candidateDeadline;
            var remaining = candidateDeadline - DateTimeOffset.UtcNow;
            if (remaining <= TimeSpan.Zero)
            {
                Cancellation.Cancel();
                return;
            }

            Cancellation.CancelAfter(remaining);
        }

        public long MarkDraining()
        {
            Draining = true;
            var discarded = AccountingBytes;
            BodySegments = null;
            BodyBytes = 0;
            AccountingBytes = 0;
            return discarded;
        }

        public void CancelExecution()
        {
            try
            {
                Cancellation.Cancel();
            }
            catch (ObjectDisposedException)
            {
            }
        }

        public void DisposeCancellation()
        {
            CancellationRegistration.Dispose();
            Cancellation.Dispose();
        }
    }
}
