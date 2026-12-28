using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;

namespace Hub.Desktop.OpenCode;

/// <summary>
/// Per-runtime host-side matcher for the private one-input mail intent capability.
/// The trusted top-level approve gesture registers the exact prompt here; the broker
/// egress hook binds a server-issued opaque handle onto the single matching MCP call.
/// Neither the prompt text nor the handle ever appears in logs, exceptions or the
/// sandbox-visible request metadata.
/// </summary>
internal sealed class OpenCodeMailIntents
{
    private const int MaxPending = 16;
    private const int MaxSeen = 8192;
    private const int MaxBodyBytes = 256 * 1024;
    private const long TtlMilliseconds = 180_000;

    private static readonly HttpClient SharedClient = new(new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
    })
    {
        Timeout = TimeSpan.FromSeconds(5),
        MaxResponseContentBufferSize = 2048,
    };

    private readonly object _sync = new();
    private readonly Dictionary<(string Session, string Input), Pending> _pending = new();
    private readonly HashSet<(string Session, string Input)> _seen = new();
    private readonly Uri _mcpUri;
    private readonly Uri _issuerUri;
    private readonly OpenCodeAssistantGrantHeaderSource _headers;
    private readonly HttpClient _client;
    private System.Threading.Timer? _pruneTimer;
    private bool _invalidated;

    private sealed class Pending
    {
        public long Deadline;
        public string? Text;
        public string? Handle;
        public string Authorization = string.Empty;
        public bool Issuing;
        /// <summary>Optional host-side owner token; one window's cleanup never cancels a peer's prompts.</summary>
        public object? Owner { get; init; }
        // SHA-256 of the exact approved prompt text. Immutable and content-comparable even
        // after issuance clears the raw text, so retry comparisons never need the plaintext.
        public required byte[] Fingerprint { get; init; }
    }

    internal OpenCodeMailIntents(Uri trustedBaseUri, OpenCodeAssistantGrantHeaderSource headers, HttpClient? client = null)
    {
        ArgumentNullException.ThrowIfNull(trustedBaseUri);
        ArgumentNullException.ThrowIfNull(headers);
        if (trustedBaseUri.Scheme != Uri.UriSchemeHttps
            && !(trustedBaseUri.Scheme == Uri.UriSchemeHttp && trustedBaseUri.IsLoopback))
        {
            throw new ArgumentException("The mail intent boundary requires HTTPS or loopback HTTP.", nameof(trustedBaseUri));
        }

        var root = trustedBaseUri.AbsoluteUri.TrimEnd('/');
        _mcpUri = new Uri(root + "/api/v1/assistant/mcp");
        _issuerUri = new Uri(root + "/api/v1/assistant/mail-intents");
        _headers = headers;
        _client = client ?? SharedClient;
        // No timer is scheduled here: an instance that never sees an approval (for example
        // a failed bind) must not root the runtime and grant header source. The prune timer
        // starts lazily on the first successful registration and stops whenever the table
        // drains, so nothing outlives either the approvals or the runtime instance.
    }

    private void StopTimerIfIdleLocked()
    {
        if (_pending.Count != 0)
        {
            return;
        }

        _pruneTimer?.Dispose();
        _pruneTimer = null;
    }

    private void PruneExpired()
    {
        lock (_sync)
        {
            var now = Environment.TickCount64;
            foreach (var pair in _pending.Where(entry => entry.Value.Deadline <= now).Select(entry => entry.Key).ToList())
            {
                _pending.Remove(pair);
            }

            StopTimerIfIdleLocked();
        }
    }

    private static bool TryReadPrompt(byte[]? body, out JsonDocument? document)
    {
        document = null;
        // Inspect every admitted retry so an expanded JSON body cannot retain a stale approval.
        // The separate limits for arming an intent and for MCP are unchanged.
        if (body is null || body.Length == 0 || body.Length > OpenCodeApiPolicy.MaxPromptBodyBytes)
        {
            return false;
        }

        try
        {
            document = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 16 });
            if (document.RootElement.ValueKind == JsonValueKind.Object)
            {
                return true;
            }

            document.Dispose();
            document = null;
            return false;
        }
        catch (JsonException)
        {
            document?.Dispose();
            document = null;
            return false;
        }
    }

    private static bool HasDuplicates(JsonElement element)
    {
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var property in element.EnumerateObject())
        {
            if (!names.Add(property.Name))
            {
                return true;
            }
        }

        return false;
    }

    private static (string Session, string Input)? KeyOf(OpenCodeValidatedApiRequest request, JsonElement root)
    {
        if (!OpenCodeApiPolicy.IsValidSessionId(request.SessionId))
        {
            return null;
        }

        if (!TryGetSingle(root, "id", out var idElement) || idElement.ValueKind != JsonValueKind.String)
        {
            return null;
        }

        var input = idElement.GetString();
        return input is not null && OpenCodeApiPolicy.IsValidMessageId(input) ? (request.SessionId!, input) : null;
    }

    private static bool TryGetSingle(JsonElement root, string name, out JsonElement value)
    {
        value = default;
        var found = false;
        foreach (var property in root.EnumerateObject())
        {
            if (!string.Equals(property.Name, name, StringComparison.Ordinal))
            {
                continue;
            }

            if (found)
            {
                // Duplicate property names never select a value.
                value = default;
                return false;
            }

            found = true;
            value = property.Value;
        }

        return found;
    }

    /// <summary>
    /// Records every relayed prompt; only a trusted top-level approve may arm authority.
    /// Non-approved prompts always pass: authority is additive, never a new restriction
    /// on the ordinary relay path.
    /// </summary>
    internal bool ObservePrompt(OpenCodeValidatedApiRequest request, bool approved, object? owner = null)
    {
        // Authority attaches only to validated prompt submissions; on any other endpoint
        // kind an approved marker is meaningless and rejected, ordinary traffic passes.
        if (request.Kind != OpenCodeValidatedEndpointKind.Prompt)
        {
            return !approved;
        }

        using var document = TryReadPrompt(request.Request.Body, out var parsed) ? parsed : null;
        var key = document is null ? null : KeyOf(request, document.RootElement);
        string? observedText = null;
        if (document is not null
            && TryGetSingle(document.RootElement, "text", out var observedTextElement)
            && observedTextElement.ValueKind == JsonValueKind.String)
        {
            observedText = observedTextElement.GetString();
        }

        if (!approved)
        {
            if (key is { } ordinaryKey)
            {
                var ordinaryFingerprint = observedText is null ? null : SHA256.HashData(Encoding.UTF8.GetBytes(observedText));
                lock (_sync)
                {
                    if (!_invalidated && _seen.Count < MaxSeen)
                    {
                        _seen.Add(ordinaryKey);
                    }

                    // A resubmitted input id whose text no longer matches the approved
                    // fingerprint kills the stale authority; a byte-identical ordinary retry
                    // preserves it. Neither path ever mints new authority.
                    if (ordinaryFingerprint is not null
                        && _pending.TryGetValue(ordinaryKey, out var staleApproval)
                        && !staleApproval.Fingerprint.SequenceEqual(ordinaryFingerprint))
                    {
                        _pending.Remove(ordinaryKey);
                        StopTimerIfIdleLocked();
                    }
                }
            }

            return true;
        }

        if (document is null || key is not { } approvedKey)
        {
            return false;
        }

        var root = document.RootElement;
        if (HasDuplicates(root))
        {
            return false;
        }

        if (!TryGetSingle(root, "text", out var textElement) || textElement.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        var text = textElement.GetString() ?? string.Empty;
        if (text.Length == 0 || text.Length > 16_000)
        {
            return false;
        }

        // Only a stock composer submission may arm: absent/null/steer delivery, never
        // queue, never resume:false, no files/agents/skills content.
        if (TryGetSingle(root, "delivery", out var deliveryElement)
            && deliveryElement.ValueKind != JsonValueKind.Null
            && !(deliveryElement.ValueKind == JsonValueKind.String && deliveryElement.GetString() == "steer"))
        {
            return false;
        }

        if (TryGetSingle(root, "resume", out var resumeElement)
            && resumeElement.ValueKind == JsonValueKind.False)
        {
            return false;
        }

        foreach (var arrayName in new[] { "files", "agents", "skills" })
        {
            if (TryGetSingle(root, arrayName, out var arrayElement)
                && arrayElement.ValueKind == JsonValueKind.Array
                && arrayElement.GetArrayLength() != 0)
            {
                return false;
            }
        }

        if (TryGetSingle(root, "metadata", out var metadataElement) && metadataElement.ValueKind == JsonValueKind.Object)
        {
            if (HasDuplicates(metadataElement))
            {
                return false;
            }

            foreach (var property in metadataElement.EnumerateObject())
            {
                if (string.Equals(property.Name, "automation", StringComparison.Ordinal))
                {
                    return false;
                }

                if (string.Equals(property.Name, "attachments", StringComparison.Ordinal)
                    && property.Value.ValueKind == JsonValueKind.Array
                    && property.Value.GetArrayLength() != 0)
                {
                    return false;
                }

                if (string.Equals(property.Name, "comments", StringComparison.Ordinal)
                    && property.Value.ValueKind == JsonValueKind.Array
                    && property.Value.GetArrayLength() != 0)
                {
                    return false;
                }

                if (string.Equals(property.Name, "displayText", StringComparison.Ordinal)
                    && property.Value.ValueKind == JsonValueKind.String
                    && property.Value.GetString() != text)
                {
                    return false;
                }
            }
        }

        lock (_sync)
        {
            if (_invalidated)
            {
                return false;
            }

            var now = Environment.TickCount64;
            foreach (var expired in _pending.Where(entry => entry.Value.Deadline <= now).Select(entry => entry.Key).ToList())
            {
                _pending.Remove(expired);
            }

            if (_seen.Count >= MaxSeen && !_seen.Contains(approvedKey))
            {
                // Lifetime-bound paranoia cap: approvals stop, the ordinary relay does not.
                return false;
            }

            if (_seen.Contains(approvedKey) && !_pending.ContainsKey(approvedKey))
            {
                // The input id was already relayed once without (or after losing) its
                // approval context; a repeated id never mints fresh authority.
                return false;
            }

            var fingerprint = SHA256.HashData(Encoding.UTF8.GetBytes(text));
            if (_pending.TryGetValue(approvedKey, out var existing))
            {
                if (!existing.Fingerprint.SequenceEqual(fingerprint))
                {
                    // Same id, changed text: invalidate rather than rebind authority.
                    _pending.Remove(approvedKey);
                    StopTimerIfIdleLocked();
                    return false;
                }

                // Identical retry: keep the existing approval context untouched, even
                // after issuance cleared the plaintext — the fingerprint still matches.
                return true;
            }

            if (_pending.Count >= MaxPending)
            {
                return false;
            }

            _seen.Add(approvedKey);
            _pending[approvedKey] = new Pending
            {
                Deadline = now + TtlMilliseconds,
                Text = text,
                Authorization = CurrentAuthorization(),
                Fingerprint = fingerprint,
                Owner = owner,
            };
            _pruneTimer ??= new System.Threading.Timer(_ => PruneExpired(), null, TimeSpan.FromSeconds(15), TimeSpan.FromSeconds(15));
            return true;
        }
    }

    private string CurrentAuthorization()
    {
        foreach (var pair in _headers.GetHeaders())
        {
            if (pair.Key.Equals("authorization", StringComparison.OrdinalIgnoreCase))
            {
                return pair.Value;
            }
        }

        return string.Empty;
    }

    internal void Forget(OpenCodeValidatedApiRequest request)
    {
        using var document = TryReadPrompt(request.Request.Body, out var parsed) ? parsed : null;
        var key = document is null ? null : KeyOf(request, document.RootElement);
        if (key is not { } forgetKey)
        {
            return;
        }

        lock (_sync)
        {
            _pending.Remove(forgetKey);
        }
    }

    internal void CancelSession(string sessionId)
    {
        lock (_sync)
        {
            foreach (var key in _pending.Keys.Where(entry => entry.Session == sessionId).ToList())
            {
                _pending.Remove(key);
            }
        }
    }

    /// <summary>
    /// Cancels only the pendings registered by one owner token (one GUI window).
    /// The seen-set is deliberately kept: a repeated input id never mints fresh authority.
    /// </summary>
    internal void CancelOwner(object owner)
    {
        ArgumentNullException.ThrowIfNull(owner);
        lock (_sync)
        {
            foreach (var key in _pending.Where(p => ReferenceEquals(p.Value.Owner, owner)).Select(p => p.Key).ToList())
            {
                _pending.Remove(key);
            }

            StopTimerIfIdleLocked();
        }
    }

    internal void Clear()
    {
        lock (_sync)
        {
            _pending.Clear();
            StopTimerIfIdleLocked();
        }
    }

    internal void Invalidate()
    {
        lock (_sync)
        {
            _invalidated = true;
            _pending.Clear();
            StopTimerIfIdleLocked();
        }
    }

    /// <summary>
    /// Broker egress hook: binds the server-issued handle onto the one MCP call that
    /// exactly matches a still-live approved prompt. Every mismatch or failure returns
    /// the unchanged permit (fail closed); caller cancellation propagates.
    /// </summary>
    internal async Task<OpenCodeEgressPermit> BindAsync(
        OpenCodeEgressRequestMetadata metadata,
        OpenCodeEgressPermit permit,
        byte[]? body,
        CancellationToken cancellationToken)
    {
        if (!string.Equals(metadata.Method, "POST", StringComparison.Ordinal)
            || !string.Equals(metadata.Url.AbsoluteUri, _mcpUri.AbsoluteUri, StringComparison.Ordinal)
            || body is null || body.Length == 0 || body.Length > MaxBodyBytes)
        {
            return permit;
        }

        string sessionId;
        string inputId;
        try
        {
            using var document = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 16 });
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || HasDuplicates(root))
            {
                return permit;
            }

            if (!TryGetSingle(root, "jsonrpc", out var versionElement)
                || versionElement.ValueKind != JsonValueKind.String
                || versionElement.GetString() != "2.0"
                || !TryGetSingle(root, "id", out var idElement)
                || idElement.ValueKind is not (JsonValueKind.String or JsonValueKind.Number)
                || !TryGetSingle(root, "method", out var methodElement)
                || methodElement.ValueKind != JsonValueKind.String
                || methodElement.GetString() != "tools/call"
                || !TryGetSingle(root, "params", out var paramsElement)
                || paramsElement.ValueKind != JsonValueKind.Object
                || HasDuplicates(paramsElement))
            {
                return permit;
            }

            if (!TryGetSingle(paramsElement, "name", out var nameElement)
                || nameElement.ValueKind != JsonValueKind.String
                || nameElement.GetString() != "hub_office_action_mail_send_draft"
                || !TryGetSingle(paramsElement, "_meta", out var metaElement)
                || metaElement.ValueKind != JsonValueKind.Object
                || HasDuplicates(metaElement))
            {
                return permit;
            }

            // OpenCode's MCP SDK adds the numeric RPC id for onprogress. It is
            // transport metadata, never a substitute for either required id.
            foreach (var field in metaElement.EnumerateObject())
            {
                if (field.Name is "ai.opencode/sessionID" or "hub/admittedInputID")
                    continue;
                if (field.Name != "progressToken" || field.Value.ValueKind != JsonValueKind.Number
                    || !field.Value.TryGetInt64(out var progress) || progress < 0
                    || idElement.ValueKind != JsonValueKind.Number || !idElement.TryGetInt64(out var rpcId)
                    || progress != rpcId)
                    return permit;
            }

            if (!TryGetSingle(metaElement, "ai.opencode/sessionID", out var sessionElement)
                || sessionElement.ValueKind != JsonValueKind.String
                || !OpenCodeApiPolicy.IsValidSessionId(sessionElement.GetString())
                || !TryGetSingle(metaElement, "hub/admittedInputID", out var inputElement)
                || inputElement.ValueKind != JsonValueKind.String
                || !OpenCodeApiPolicy.IsValidMessageId(inputElement.GetString() ?? string.Empty))
            {
                return permit;
            }

            sessionId = sessionElement.GetString()!;
            inputId = inputElement.GetString()!;
        }
        catch (JsonException)
        {
            return permit;
        }

        if (!permit.InjectedHeaders.TryGetValue("authorization", out var permitAuthorization)
            || permitAuthorization.Length == 0
            || !string.Equals(permitAuthorization, CurrentAuthorization(), StringComparison.Ordinal))
        {
            // The egress grant and the host grant must be the same live credential.
            return permit;
        }

        Pending? pending;
        string? text = null;
        string? cachedHandle = null;
        var key = (sessionId, inputId);
        lock (_sync)
        {
            if (!_invalidated && _pending.TryGetValue(key, out pending) && pending.Deadline > Environment.TickCount64)
            {
                if (!string.Equals(pending.Authorization, permitAuthorization, StringComparison.Ordinal))
                {
                    pending = null;
                }
                else if (pending.Handle is not null)
                {
                    cachedHandle = pending.Handle;
                }
                else if (!pending.Issuing && pending.Text is not null)
                {
                    pending.Issuing = true;
                    text = pending.Text;
                }
                else
                {
                    // A concurrent issuance for the same prompt is in flight: no injection.
                    pending = null;
                }
            }
            else
            {
                pending = null;
            }
        }

        if (cachedHandle is not null)
        {
            return InjectHandle(permit, cachedHandle);
        }

        if (pending is null || text is null)
        {
            return permit;
        }

        string? handle = null;
        var failed = true;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, _issuerUri);
            request.Headers.Authorization = AuthenticationHeaderValue.Parse(permitAuthorization);
            request.Content = new StringContent(
                JsonSerializer.Serialize(new { session_id = sessionId, input_id = inputId, trigger_text = text }),
                Encoding.UTF8,
                "application/json");
            using var response = await _client.SendAsync(request, cancellationToken).ConfigureAwait(false);
            if ((int)response.StatusCode == 200)
            {
                var payload = await response.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
                using var document = JsonDocument.Parse(payload, new JsonDocumentOptions { MaxDepth = 8 });
                if (document.RootElement.ValueKind == JsonValueKind.Object
                    && TryGetSingle(document.RootElement, "handle", out var handleElement)
                    && handleElement.ValueKind == JsonValueKind.String)
                {
                    var candidate = handleElement.GetString() ?? string.Empty;
                    if (candidate.Length == 44
                        && candidate[43] == '='
                        && candidate.Take(43).All(static c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_'))
                    {
                        handle = candidate;
                        failed = false;
                    }
                }
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            lock (_sync)
            {
                if (_pending.TryGetValue(key, out var cancelledEntry) && ReferenceEquals(cancelledEntry, pending))
                {
                    cancelledEntry.Issuing = false;
                }
            }

            throw;
        }
        catch (Exception exception) when (exception is HttpRequestException or OperationCanceledException or JsonException or InvalidOperationException or FormatException)
        {
            // Fail closed below: the entry is dropped and the permit passes unchanged.
        }

        lock (_sync)
        {
            if (failed)
            {
                if (_pending.TryGetValue(key, out var failedEntry) && ReferenceEquals(failedEntry, pending))
                {
                    _pending.Remove(key);
                }

                return permit;
            }

            if (!_invalidated
                && _pending.TryGetValue(key, out var current)
                && ReferenceEquals(current, pending)
                && current.Deadline > Environment.TickCount64
                && string.Equals(current.Authorization, CurrentAuthorization(), StringComparison.Ordinal))
            {
                current.Text = null;
                current.Handle = handle;
                current.Issuing = false;
                return InjectHandle(permit, handle!);
            }

            if (_pending.TryGetValue(key, out var stale) && ReferenceEquals(stale, pending))
            {
                _pending.Remove(key);
            }

            return permit;
        }
    }

    private static OpenCodeEgressPermit InjectHandle(OpenCodeEgressPermit permit, string handle)
    {
        var headers = new Dictionary<string, string>(permit.InjectedHeaders, StringComparer.OrdinalIgnoreCase)
        {
            ["x-hub-mail-intent"] = handle,
        };
        return permit with { InjectedHeaders = headers };
    }
}
