using System.Text.Json;

namespace Hub.AgentIsolation;

public sealed partial class OpenCodePipeBroker
{
    private readonly SemaphoreSlim _webReplyLock = new(1, 1);
    private sealed record WebUse(OpenCodeWebPermission Permission, long Expires)
    {
        internal TaskCompletionSource<bool> Delivered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private readonly Dictionary<string, WebUse> _webUses = new(StringComparer.Ordinal);

    internal async ValueTask<OpenCodeApiStream> ReplyToWebPermissionAsync(
        OpenCodeApiRequestMetadata request, OpenCodeWebPermission displayed, CancellationToken cancellationToken)
    {
        if (!OpenCodeApiPolicy.TryValidateTrustedWebReply(request, _options.IsolatedWorkingDirectory, out var validated, out _)
            || !OpenCodeApiPolicy.TryMatchPermissionRequest(validated!.Request.Path, out var sessionId, out var requestId, out _)
            || sessionId != displayed.SessionId || requestId != displayed.RequestId
            || !OpenCodeWebPermission.IsTarget(displayed.Action, displayed.Target)
            || !_sessionFamily.IsFamilySession(sessionId!)
            || (displayed.Action == "websearch" ? _options.WebSearchEndpoint is null : !_options.EnableWebfetch))
            return CreateDocumentActionResponse(Task.FromResult(403), static () => { });

        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, _sessionCancellation.Token);
        var token = lifetime.Token;
        await _webReplyLock.WaitAsync(token).ConfigureAwait(false);
        try
        {
            var pending = await ReadPendingWebPermissionAsync(validated.Request.Path[..^"/reply".Length], token).ConfigureAwait(false);
            if (pending != displayed)
                return CreateDocumentActionResponse(Task.FromResult(404), static () => { });

            var once = OpenCodeApiPolicy.TryReadPermissionDecision(validated.Request.Body, out var decision) && decision == "once";
            WebUse? use = null;
            if (once)
            {
                lock (_sync)
                {
                    ThrowIfNotRunningNoLock();
                    token.ThrowIfCancellationRequested();
                    var now = Environment.TickCount64;
                    foreach (var expired in _webUses.Where(item => item.Value.Expires <= now).Select(item => item.Key).ToArray())
                        _webUses.Remove(expired);
                    use = new WebUse(pending, now + 30_000);
                    if (_webUses.Count >= 32 || !_webUses.TryAdd(requestId!, use))
                        return CreateDocumentActionResponse(Task.FromResult(409), static () => { });
                }
            }

            var delivered = false;
            try
            {
                await using var reply = await StartValidatedApiRequestAsync(validated.Request, token).ConfigureAwait(false);
                var status = (await reply.ResponseStart.WaitAsync(token).ConfigureAwait(false)).Status;
                await reply.Completion.WaitAsync(token).ConfigureAwait(false);
                delivered = status == 204;
                return CreateDocumentActionResponse(Task.FromResult(status), static () => { });
            }
            finally
            {
                use?.Delivered.TrySetResult(delivered);
                if (once && !delivered)
                {
                    lock (_sync)
                        _webUses.Remove(requestId!);
                }
            }
        }
        finally
        {
            _webReplyLock.Release();
        }
    }

    private async Task<OpenCodeWebPermission?> ReadPendingWebPermissionAsync(string path, CancellationToken token)
    {
        await using var response = await StartValidatedApiRequestAsync(new("GET", path, []), token).ConfigureAwait(false);
        if ((await response.ResponseStart.WaitAsync(token).ConfigureAwait(false)).Status != 200)
            return null;
        using var body = new MemoryStream();
        await foreach (var chunk in response.Body.ReadAllAsync(token).ConfigureAwait(false))
        {
            if (body.Length + chunk.Length > 16 * 1024)
                return null;
            body.Write(chunk);
        }
        await response.Completion.WaitAsync(token).ConfigureAwait(false);
        try
        {
            using var json = JsonDocument.Parse(body.ToArray(), new JsonDocumentOptions { MaxDepth = 12 });
            return json.RootElement.ValueKind == JsonValueKind.Object && json.RootElement.TryGetProperty("data", out var data)
                ? OpenCodeWebPermission.Read(data) : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private void RevokeWebUses(string sessionId)
    {
        lock (_sync)
        {
            foreach (var key in _webUses.Where(item => item.Value.Permission.SessionId == sessionId).Select(item => item.Key).ToArray())
                _webUses.Remove(key);
        }
    }

    private async ValueTask<bool> TryConsumeWebUseAsync(string? id, string action, string? target, CancellationToken token)
    {
        if (!OpenCodeApiPolicy.IsPermissionRequestId(id) || target is null)
            return false;
        WebUse? use;
        lock (_sync)
        {
            if (_state != OpenCodePipeBrokerState.Running || token.IsCancellationRequested
                || !_webUses.TryGetValue(id!, out use) || use.Expires <= Environment.TickCount64
                || use.Permission.Action != action || use.Permission.Target != target)
                return false;
        }

        if (!await use.Delivered.Task.WaitAsync(token).ConfigureAwait(false))
            return false;
        lock (_sync)
        {
            return _state == OpenCodePipeBrokerState.Running && !token.IsCancellationRequested
                && use.Expires > Environment.TickCount64 && _sessionFamily.IsFamilySession(use.Permission.SessionId)
                && _webUses.TryGetValue(id!, out var current) && ReferenceEquals(current, use) && _webUses.Remove(id!);
        }
    }
}
