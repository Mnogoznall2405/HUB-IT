using System.IO;
using System.Text;
using System.Text.Json;

namespace Hub.AgentIsolation;

public sealed record OpenCodeApprovedModel(string ProviderId, string Id, string? Variant = null)
{
    public string Key => ProviderId + "/" + Id + (Variant is null ? string.Empty : "#" + Variant);
}

public sealed record OpenCodeApiPolicyOptions
{
    public bool EnableQuestionReplies { get; init; }
    public IReadOnlySet<string> ApprovedAgents { get; init; } = new HashSet<string>(StringComparer.Ordinal) { "build", "plan" };
    public IReadOnlySet<string> ApprovedModels { get; init; } = new HashSet<string>(StringComparer.Ordinal);
    public int MaxPromptTextBytes { get; init; } = 128 * 1024;
    public int MaxTitleLength { get; init; } = 200;
}

public enum OpenCodeValidatedEndpointKind
{
    Other,
    CreateSession,
    Prompt,
    SessionBound,
}

public sealed record OpenCodeValidatedApiRequest(
    OpenCodeApiRequestMetadata Request,
    OpenCodeValidatedEndpointKind Kind,
    string? SessionId)
{
    internal OpenCodeWebPermission? DisplayedWebPermission { get; init; }
}

public sealed record OpenCodeApiPolicyRejection(string Code, string Message);

public static class OpenCodeApiPolicy
{
    // The UTF-8 prompt and its displayText echo can each expand up to sixfold
    // when Utf8JsonWriter normalizes the request for the second validation.
    public const int MaxPromptBodyBytes = 2 * 1024 * 1024;
    private const int MaxRequestTargetLength = 2048;
    private const int MaxQueryLength = 2048;
    private const int MaxQueryParameterCount = 12;
    private const int MaxQueryKeyLength = 64;
    private const int MaxQueryValueLength = 1024;
    private const int MaxDirectoryLength = 512;
    private const int MaxSearchLength = 256;
    private const int MaxProjectLength = 256;
    private const int MaxSubpathLength = 512;
    private const int MaxCursorLength = 1024;
    private const int MaxModelTypeLength = 64;
    private const int MaxSessionPageLimit = 500;
    private const int MaxMessagePageLimit = 200;

    private static readonly Encoding StrictUtf8 = new UTF8Encoding(
        encoderShouldEmitUTF8Identifier: false,
        throwOnInvalidBytes: true);

    private static readonly string[] ExplicitlyDeniedSegments =
    [
        "artifact",
        "automation",
        "client-mcp",
        "command",
        "config",
        "credential",
        "debug",
        "fs",
        "generate",
        "integration",
        "location",
        "machine",
        "mcp",
        "persistent-pty",
        "plugin",
        "project",
        "pty",
        "rpc",
        "share",
        "shell",
        "skill",
        "synthetic",
        "terminal",
        "update",
        "vcs",
        "worktree",
    ];

    private static readonly HashSet<string> AllowedHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "accept",
        "content-type",
    };

    private static readonly HashSet<string> ForbiddenHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "authorization",
        "cookie",
        "host",
        "origin",
        "connection",
        "content-length",
        "transfer-encoding",
        "upgrade",
    };

    public static bool TryValidate(
        string method,
        string path,
        IReadOnlyList<KeyValuePair<string, string>> headers,
        byte[]? body,
        string isolatedWorkingDirectory,
        OpenCodeApiPolicyOptions options,
        out OpenCodeValidatedApiRequest? validated,
        out OpenCodeApiPolicyRejection? rejection) =>
        TryValidateCore(method, path, headers, body, isolatedWorkingDirectory, options, false, out validated, out rejection);

    internal static bool TryValidateTrustedWebReply(
        OpenCodeApiRequestMetadata request,
        string isolatedWorkingDirectory,
        out OpenCodeValidatedApiRequest? validated,
        out OpenCodeApiPolicyRejection? rejection) =>
        TryValidateCore(request.Method, request.Path, request.Headers, request.Body, isolatedWorkingDirectory, new(),
            true, out validated, out rejection);

    private static bool TryValidateCore(
        string method,
        string path,
        IReadOnlyList<KeyValuePair<string, string>> headers,
        byte[]? body,
        string isolatedWorkingDirectory,
        OpenCodeApiPolicyOptions options,
        bool trustedWebReply,
        out OpenCodeValidatedApiRequest? validated,
        out OpenCodeApiPolicyRejection? rejection)
    {
        validated = null;
        rejection = null;
        if (!TryValidateTransport(method, path, headers, body, out var normalizedHeaders, out var requestTarget, out rejection))
        {
            return false;
        }

        var upperMethod = method.ToUpperInvariant();
        var pathOnly = requestTarget.Path;
        var queryParameters = requestTarget.QueryParameters;
        var kind = OpenCodeValidatedEndpointKind.Other;
        string? sessionId = null;
        byte[]? normalizedBody = body;
        if (trustedWebReply || TryMatchPermissionRequest(pathOnly, out _, out _, out _))
        {
            if (!TryMatchPermissionRequest(pathOnly, out sessionId, out _, out var reply)
                || queryParameters.Count != 0 || trustedWebReply != reply
                || (reply ? upperMethod != "POST" || !TryReadPermissionDecision(body, out _)
                          : upperMethod != "GET" || body is { Length: > 0 }))
            {
                rejection = new OpenCodeApiPolicyRejection("permission-request-denied", "Invalid permission read or untrusted reply.");
                return false;
            }

            kind = OpenCodeValidatedEndpointKind.SessionBound;
        }
        else if (TryMatchOwnedSessionAction(pathOnly, "/api/session/", out sessionId, out var documentAction)
            && documentAction == "hub-document")
        {
            if (upperMethod != "POST" || queryParameters.Count != 0 || !OpenCodeDocumentAction.TryParse(body, out _))
            {
                rejection = new OpenCodeApiPolicyRejection("document-action-denied", "Invalid saved document action.");
                return false;
            }

            kind = OpenCodeValidatedEndpointKind.SessionBound;
        }
        else if (upperMethod == "POST" && pathOnly == "/api/session")
        {
            kind = OpenCodeValidatedEndpointKind.CreateSession;
            if (!TryValidateCreateSessionBody(body, isolatedWorkingDirectory, options, out normalizedBody, out rejection))
            {
                return false;
            }
        }
        else if (TryMatchOwnedSessionAction(pathOnly, "/api/session/", out sessionId, out var action)
            && action is "" or "model" or "prompt" or "message" or "interrupt" or "form" or "permission" or "view" or "inbox")
        {
            kind = OpenCodeValidatedEndpointKind.SessionBound;
            if (action == "")
            {
                if (upperMethod != "GET")
                {
                    rejection = new OpenCodeApiPolicyRejection("method-not-allowed", "The session read endpoint requires GET.");
                    return false;
                }
            }
            else if (action == "model")
            {
                if (upperMethod != "POST")
                {
                    rejection = new OpenCodeApiPolicyRejection("method-not-allowed", "The session model endpoint requires POST.");
                    return false;
                }

                if (!TryValidateSwitchModelBody(body, options, out normalizedBody, out rejection))
                {
                    return false;
                }
            }
            else if (action == "prompt")
            {
                if (upperMethod != "POST")
                {
                    rejection = new OpenCodeApiPolicyRejection("method-not-allowed", "The prompt endpoint requires POST.");
                    return false;
                }

                kind = OpenCodeValidatedEndpointKind.Prompt;
                if (!TryValidatePromptBody(body, options, out normalizedBody, out rejection))
                {
                    return false;
                }
            }
            else if (action == "view")
            {
                if (upperMethod != "POST")
                {
                    rejection = new OpenCodeApiPolicyRejection("method-not-allowed", "The session view endpoint requires POST.");
                    return false;
                }

                if (!TryValidateViewBody(body, out normalizedBody, out rejection))
                {
                    return false;
                }
            }
            else if ((action == "message" && upperMethod != "GET") || (action == "interrupt" && upperMethod != "POST")
                || (action == "form" && upperMethod != "GET") || (action == "permission" && upperMethod != "GET")
                || (action == "inbox" && upperMethod != "GET"))
            {
                rejection = new OpenCodeApiPolicyRejection("method-not-allowed", "The session endpoint method is not allowed.");
                return false;
            }
        }
        else if (TryMatchOwnedSessionAction(pathOnly, "/api/experimental/session/", out sessionId, out var experimentalAction)
            && experimentalAction == "wait")
        {
            kind = OpenCodeValidatedEndpointKind.SessionBound;
            if (upperMethod != "POST")
            {
                rejection = new OpenCodeApiPolicyRejection("method-not-allowed", "The wait endpoint requires POST.");
                return false;
            }
        }
        else if (TryMatchQuestionAction(pathOnly, out sessionId, out var reply))
        {
            if (!options.EnableQuestionReplies || queryParameters.Count != 0
                || (reply ? upperMethod != "POST" || !IsQuestionReply(body)
                          : upperMethod != "DELETE" || body is { Length: > 0 }))
            {
                rejection = new OpenCodeApiPolicyRejection("question-request-denied", "Invalid question reply or dismissal.");
                return false;
            }

            kind = OpenCodeValidatedEndpointKind.SessionBound;
        }

        if (!trustedWebReply && !IsEndpointAllowed(upperMethod, pathOnly, queryParameters))
        {
            rejection = new OpenCodeApiPolicyRejection("endpoint-denied", "The endpoint is outside the brokered OpenCode API allowlist.");
            return false;
        }

        if (!TryValidateHostLocationConstraints(pathOnly, queryParameters, isolatedWorkingDirectory))
        {
            rejection = new OpenCodeApiPolicyRejection("location-mismatch", "Catalog location queries must exactly match the isolated working directory.");
            return false;
        }

        var canonicalTarget = CanonicalizeEmptyLocationDirectory(path, pathOnly, queryParameters, isolatedWorkingDirectory);
        validated = new OpenCodeValidatedApiRequest(
            new OpenCodeApiRequestMetadata(upperMethod, canonicalTarget, normalizedHeaders, normalizedBody),
            kind,
            sessionId);
        return true;
    }

    private static string CanonicalizeEmptyLocationDirectory(
        string originalTarget,
        string pathOnly,
        IReadOnlyDictionary<string, string> queryParameters,
        string isolatedWorkingDirectory)
    {
        if (!queryParameters.TryGetValue("location[directory]", out var directory) || directory.Length != 0)
        {
            return originalTarget;
        }

        var canonicalQuery = string.Join("&", queryParameters.Select(pair =>
            pair.Key == "location[directory]"
                ? "location%5Bdirectory%5D=" + Uri.EscapeDataString(NormalizeDirectory(isolatedWorkingDirectory))
                : Uri.EscapeDataString(pair.Key) + "=" + Uri.EscapeDataString(pair.Value)));
        return pathOnly + "?" + canonicalQuery;
    }

    public static bool IsPromptPost(string? method, string? path) =>
        method == "POST" && path is not null &&
        TryMatchOwnedSessionAction(path, "/api/session/", out _, out var action) && action == "prompt";

    public static bool IsValidSessionId(string? value)
    {
        return value is not null
            && value.Length == 30
            && value.StartsWith("ses_", StringComparison.Ordinal)
            && value.Skip(4).All(char.IsAsciiLetterOrDigit);
    }

    internal static bool IsMessageId(string? value, string prefix = "msg_") =>
        value is { Length: > 4 and <= 80 } && value.StartsWith(prefix, StringComparison.Ordinal)
        && value.AsSpan(4).IndexOfAnyExcept("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") < 0;

    internal static bool IsDocumentDownloadName(string name)
    {
        if (name.Length is <= 4 or > 100 || !char.IsAsciiLetterOrDigit(name[0]))
        {
            return false;
        }

        var extensionIndex = name.LastIndexOf('.');
        if (extensionIndex <= 0 || extensionIndex == name.Length - 1)
        {
            return false;
        }

        var extension = name[extensionIndex..];
        return extension is ".docx" or ".xlsx" or ".pptx" or ".pdf" or ".txt" or ".csv" or ".tsv" or ".eml"
            && name[..extensionIndex].All(ch => char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_');
    }

    public static bool IsValidMessageId(string value)
    {
        return value.Length is > 4 and <= 64
            && value.StartsWith("msg_", StringComparison.Ordinal)
            && value.Skip(4).All(char.IsAsciiLetterOrDigit);
    }

    private sealed record OpenCodeRequestTarget(
        string Path,
        IReadOnlyDictionary<string, string> QueryParameters);

    private static bool TryValidateTransport(
        string method,
        string path,
        IReadOnlyList<KeyValuePair<string, string>> headers,
        byte[]? body,
        out IReadOnlyList<KeyValuePair<string, string>> normalizedHeaders,
        out OpenCodeRequestTarget requestTarget,
        out OpenCodeApiPolicyRejection? rejection)
    {
        normalizedHeaders = [];
        requestTarget = null!;
        rejection = null;
        if (method is not ("GET" or "POST" or "DELETE"))
        {
            rejection = new OpenCodeApiPolicyRejection("method-not-allowed", "The relay does not support this method.");
            return false;
        }

        // Keep the host-side canonical target and query byte semantics identical to the broker
        // admission policy. The broker still repeats this as the final authoritative check; this
        // early parse is what prevents a malformed or divergent target from ever reaching it.
        if (!TrySplitCanonicalRequestTarget(path, out var pathOnly, out var query)
            || !TryDecodeQuery(query, out var queryParameters))
        {
            rejection = new OpenCodeApiPolicyRejection("invalid-path", "The API request target or query is invalid.");
            return false;
        }

        var bodyLimit = IsPromptPost(method, path) ? MaxPromptBodyBytes
            : pathOnly == "/api/hub-documents/upload" ? 64 * 1024 : 48 * 1024;
        if (body is not null && body.Length > bodyLimit)
        {
            rejection = new OpenCodeApiPolicyRejection("body-too-large", "The API request body exceeds the broker limit.");
            return false;
        }

        if (headers.Count > 8)
        {
            rejection = new OpenCodeApiPolicyRejection("too-many-headers", "Too many API request headers.");
            return false;
        }

        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var output = new List<KeyValuePair<string, string>>();
        foreach (var header in headers)
        {
            if (ForbiddenHeaders.Contains(header.Key))
            {
                rejection = new OpenCodeApiPolicyRejection("header-denied", "Hop-by-hop, credential, origin, host, and framing headers are never forwarded.");
                return false;
            }

            if (!AllowedHeaders.Contains(header.Key)
                || header.Value.Length == 0
                || header.Value.Length > 1024
                || header.Value.Any(ch => char.IsControl(ch) && ch != '\t')
                || !names.Add(header.Key))
            {
                rejection = new OpenCodeApiPolicyRejection("header-denied", "The API request header is outside the broker safe list.");
                return false;
            }

            output.Add(new KeyValuePair<string, string>(header.Key.ToLowerInvariant(), header.Value));
        }

        normalizedHeaders = output;
        requestTarget = new OpenCodeRequestTarget(pathOnly, queryParameters);
        return true;
    }

    private static bool TryValidateCreateSessionBody(
        byte[]? body,
        string isolatedWorkingDirectory,
        OpenCodeApiPolicyOptions options,
        out byte[]? normalizedBody,
        out OpenCodeApiPolicyRejection? rejection)
    {
        normalizedBody = body;
        rejection = null;
        if (body is null || body.Length == 0)
        {
            return true;
        }

        if (!TryParseObject(body, out var document, out rejection))
        {
            return false;
        }

        var parsedDocument = document!;
        using (parsedDocument)
        {
            var root = parsedDocument.RootElement;
            if (HasProperty(root, "parentID") || HasProperty(root, "permissions"))
            {
                rejection = new OpenCodeApiPolicyRejection("session-field-denied", "parentID and permissions are never accepted from the GUI relay.");
                return false;
            }

            var allowed = new HashSet<string>(StringComparer.Ordinal) { "id", "title", "agent", "model", "location", "metadata" };
            foreach (var property in root.EnumerateObject())
            {
                if (!allowed.Contains(property.Name))
                {
                    rejection = new OpenCodeApiPolicyRejection("session-field-denied", "The session create body contains an unsupported property.");
                    return false;
                }
            }

            using var output = new MemoryStream();
            using (var writer = new Utf8JsonWriter(output))
            {
                writer.WriteStartObject();
                if (TryGetSingle(root, "id", out var idElement))
                {
                    if (idElement.ValueKind != JsonValueKind.String || !IsValidSessionId(idElement.GetString()))
                    {
                        rejection = new OpenCodeApiPolicyRejection("invalid-session-id", "The requested session id is invalid.");
                        return false;
                    }

                    writer.WriteString("id", idElement.GetString());
                }

                if (TryGetSingle(root, "title", out var titleElement))
                {
                    var title = titleElement.ValueKind == JsonValueKind.String ? titleElement.GetString() : null;
                    if (title is null || title.Length > options.MaxTitleLength || title.Any(char.IsControl))
                    {
                        rejection = new OpenCodeApiPolicyRejection("invalid-title", "The session title is too long or contains control characters.");
                        return false;
                    }

                    writer.WriteString("title", title);
                }

                if (TryGetSingle(root, "agent", out var agentElement))
                {
                    var agent = agentElement.ValueKind == JsonValueKind.String ? agentElement.GetString() : null;
                    if (agent is null || agent.Length > 128 || agent.Any(char.IsControl) || !options.ApprovedAgents.Contains(agent))
                    {
                        rejection = new OpenCodeApiPolicyRejection("agent-not-approved", "The requested agent is not approved for this relay runtime.");
                        return false;
                    }

                    writer.WriteString("agent", agent);
                }

                if (TryGetSingle(root, "model", out var modelElement))
                {
                    if (!TryValidateModel(modelElement, options, out var modelJson))
                    {
                        rejection = new OpenCodeApiPolicyRejection("model-not-approved", "The requested model is not approved for this relay runtime.");
                        return false;
                    }

                    writer.WritePropertyName("model");
                    modelJson.WriteTo(writer);
                }

                if (TryGetSingle(root, "location", out var locationElement))
                {
                    if (!TryValidateLocation(locationElement, isolatedWorkingDirectory))
                    {
                        rejection = new OpenCodeApiPolicyRejection("location-mismatch", "The requested location must exactly match the isolated working directory.");
                        return false;
                    }

                    writer.WritePropertyName("location");
                    locationElement.WriteTo(writer);
                }

                if (TryGetSingle(root, "metadata", out var metadataElement))
                {
                    if (metadataElement.ValueKind != JsonValueKind.Object || metadataElement.GetRawText().Length > 2048)
                    {
                        rejection = new OpenCodeApiPolicyRejection("metadata-too-large", "Session metadata must be a bounded object.");
                        return false;
                    }

                    writer.WritePropertyName("metadata");
                    metadataElement.WriteTo(writer);
                }

                writer.WriteEndObject();
            }

            normalizedBody = output.ToArray();
            return true;
        }
    }

    private static bool TryValidateViewBody(byte[]? body, out byte[]? normalizedBody, out OpenCodeApiPolicyRejection? rejection)
    {
        normalizedBody = null;
        rejection = null;
        if (body is null || body.Length == 0 || !TryParseObject(body, out var document, out rejection))
        {
            rejection ??= new OpenCodeApiPolicyRejection("invalid-view", "A JSON view body is required.");
            return false;
        }

        var parsedDocument = document!;
        using (parsedDocument)
        {
            var root = parsedDocument.RootElement;
            foreach (var property in root.EnumerateObject())
            {
                if (property.Name != "idle" || property.Value.ValueKind != JsonValueKind.Number)
                {
                    rejection = new OpenCodeApiPolicyRejection("view-field-denied", "The session view body permits only the numeric idle field.");
                    return false;
                }
            }

            if (root.GetRawText().Length > 256)
            {
                rejection = new OpenCodeApiPolicyRejection("view-too-large", "The session view body exceeds the broker limit.");
                return false;
            }

            normalizedBody = body;
            return true;
        }
    }

    private static bool TryValidateSwitchModelBody(byte[]? body, OpenCodeApiPolicyOptions options, out byte[]? normalizedBody, out OpenCodeApiPolicyRejection? rejection)
    {
        normalizedBody = null;
        rejection = null;
        if (body is null || body.Length == 0 || !TryParseObject(body, out var document, out rejection))
        {
            rejection ??= new OpenCodeApiPolicyRejection("invalid-model-switch", "A JSON model switch body is required.");
            return false;
        }

        var parsedDocument = document!;
        using (parsedDocument)
        {
            var root = parsedDocument.RootElement;
            if (!TryGetSingle(root, "model", out var modelElement))
            {
                rejection = new OpenCodeApiPolicyRejection("invalid-model-switch", "The session model switch body must contain exactly the model object.");
                return false;
            }

            foreach (var property in root.EnumerateObject())
            {
                if (property.Name != "model")
                {
                    rejection = new OpenCodeApiPolicyRejection("model-switch-field-denied", "The session model switch body permits only the model object.");
                    return false;
                }
            }

            if (!TryValidateModel(modelElement, options, out _))
            {
                rejection = new OpenCodeApiPolicyRejection("model-not-approved", "The requested session model is not approved for this relay runtime.");
                return false;
            }

            using var output = new MemoryStream();
            using (var writer = new Utf8JsonWriter(output))
            {
                writer.WriteStartObject();
                writer.WritePropertyName("model");
                modelElement.WriteTo(writer);
                writer.WriteEndObject();
            }

            normalizedBody = output.ToArray();
            return true;
        }
    }

    // The pinned OpenCode 2.4.2 composer admits prompts as
    // {id?, text, files: [], agents: [], skills: [], metadata?, delivery?, resume?}. The relay keeps the
    // first slice narrow: no file references, no sub-agent or skill mentions, and metadata limited to the
    // display mirror plus the approved agent/model echo that steers the admission.
    private static readonly HashSet<string> PromptMetadataAllowedKeys = new(StringComparer.Ordinal)
    {
        "displayText",
        "comments",
        "attachments",
        "agent",
        "model",
    };

    private static bool TryValidatePromptBody(byte[]? body, OpenCodeApiPolicyOptions options, out byte[]? normalizedBody, out OpenCodeApiPolicyRejection? rejection)
    {
        normalizedBody = null;
        rejection = null;
        if (body is null || body.Length == 0 || !TryParseObject(body, out var document, out rejection))
        {
            rejection ??= new OpenCodeApiPolicyRejection("invalid-prompt", "A JSON prompt body is required.");
            return false;
        }

        var parsedDocument = document!;
        using (parsedDocument)
        {
            var root = parsedDocument.RootElement;
            var allowed = new HashSet<string>(StringComparer.Ordinal) { "id", "text", "resume", "files", "agents", "skills", "metadata", "delivery" };
            foreach (var property in root.EnumerateObject())
            {
                if (!allowed.Contains(property.Name))
                {
                    rejection = new OpenCodeApiPolicyRejection("prompt-field-denied", "The relay prompt slice permits only id, text, empty file/agent/skills arrays, narrowed metadata, delivery, and resume.");
                    return false;
                }
            }

            if (!TryGetSingle(root, "text", out var textElement)
                || textElement.ValueKind != JsonValueKind.String)
            {
                rejection = new OpenCodeApiPolicyRejection("invalid-prompt-text", "Prompt text must be a string.");
                return false;
            }

            var text = textElement.GetString() ?? string.Empty;
            if (string.IsNullOrWhiteSpace(text) || Encoding.UTF8.GetByteCount(text) > options.MaxPromptTextBytes)
            {
                rejection = new OpenCodeApiPolicyRejection("invalid-prompt-text", "Prompt text must be non-empty and bounded.");
                return false;
            }

            JsonElement filesElement = default;
            var hasFiles = false;
            foreach (var arrayName in new[] { "files", "agents", "skills" })
            {
                if (!TryGetSingle(root, arrayName, out var arrayElement))
                {
                    continue;
                }

                if (arrayElement.ValueKind != JsonValueKind.Array)
                {
                    rejection = new OpenCodeApiPolicyRejection("prompt-attachments-denied", "File, agent, and skill references must be arrays.");
                    return false;
                }

                if (arrayName == "files" && arrayElement.GetArrayLength() != 0)
                {
                    if (!TryValidatePromptFiles(arrayElement))
                    {
                        rejection = new OpenCodeApiPolicyRejection("prompt-files-denied", "File references must be bounded broker-uploaded image files from the isolated input folder.");
                        return false;
                    }

                    filesElement = arrayElement;
                    hasFiles = true;
                    continue;
                }

                if (arrayElement.GetArrayLength() != 0)
                {
                    rejection = new OpenCodeApiPolicyRejection("prompt-attachments-denied", "Agent and skill references are denied in the first relay slice; only empty arrays may pass.");
                    return false;
                }
            }

            string? delivery = null;
            if (TryGetSingle(root, "delivery", out var deliveryElement))
            {
                if (deliveryElement.ValueKind == JsonValueKind.Null)
                {
                    // Absent and null are equivalent for the first slice.
                }
                else if (deliveryElement.ValueKind == JsonValueKind.String)
                {
                    delivery = deliveryElement.GetString();
                    if (delivery is not ("steer" or "queue"))
                    {
                        rejection = new OpenCodeApiPolicyRejection("delivery-denied", "Prompt delivery may be absent, null, steer, or queue.");
                        return false;
                    }
                }
                else
                {
                    rejection = new OpenCodeApiPolicyRejection("delivery-denied", "Prompt delivery may be absent, null, steer, or queue.");
                    return false;
                }
            }

            JsonElement metadataElement = default;
            var hasMetadata = false;
            if (TryGetSingle(root, "metadata", out var metadataValue))
            {
                if (metadataValue.ValueKind == JsonValueKind.Null)
                {
                    // Absent and null are equivalent for the first slice.
                }
                else if (metadataValue.ValueKind != JsonValueKind.Object)
                {
                    rejection = new OpenCodeApiPolicyRejection("metadata-denied", "Prompt metadata must be an object of the narrowed relay shape.");
                    return false;
                }
                else if (!TryValidatePromptMetadata(metadataValue, options, out rejection))
                {
                    return false;
                }
                else
                {
                    metadataElement = metadataValue;
                    hasMetadata = true;
                }
            }

            using var output = new MemoryStream();
            using (var writer = new Utf8JsonWriter(output))
            {
                writer.WriteStartObject();
                if (TryGetSingle(root, "id", out var idElement))
                {
                    var id = idElement.ValueKind == JsonValueKind.String ? idElement.GetString() : null;
                    if (id is null || !IsValidMessageId(id))
                    {
                        rejection = new OpenCodeApiPolicyRejection("invalid-message-id", "The prompt message id is invalid.");
                        return false;
                    }

                    writer.WriteString("id", id);
                }

                writer.WriteString("text", text);
                writer.WritePropertyName("files");
                if (hasFiles)
                {
                    WriteNormalizedPromptFiles(writer, filesElement);
                }
                else
                {
                    writer.WriteStartArray();
                    writer.WriteEndArray();
                }

                writer.WritePropertyName("agents");
                writer.WriteStartArray();
                writer.WriteEndArray();
                writer.WritePropertyName("skills");
                writer.WriteStartArray();
                writer.WriteEndArray();
                if (hasMetadata)
                {
                    writer.WritePropertyName("metadata");
                    WriteNormalizedPromptMetadata(writer, metadataElement);
                }

                if (delivery is not null)
                {
                    writer.WriteString("delivery", delivery);
                }

                if (TryGetSingle(root, "resume", out var resumeElement))
                {
                    if (resumeElement.ValueKind == JsonValueKind.Null)
                    {
                        // Absent and null are equivalent for the first slice.
                    }
                    else if (resumeElement.ValueKind == JsonValueKind.True)
                    {
                        writer.WriteBoolean("resume", true);
                    }
                    else
                    {
                        rejection = new OpenCodeApiPolicyRejection("resume-denied", "resume may be absent, null, or true in the first relay slice.");
                        return false;
                    }
                }

                writer.WriteEndObject();
            }

            normalizedBody = output.ToArray();
            return true;
        }
    }

    private static bool TryValidatePromptMetadata(JsonElement metadata, OpenCodeApiPolicyOptions options, out OpenCodeApiPolicyRejection? rejection)
    {
        rejection = null;
        foreach (var property in metadata.EnumerateObject())
        {
            if (!PromptMetadataAllowedKeys.Contains(property.Name))
            {
                rejection = new OpenCodeApiPolicyRejection("metadata-field-denied", "Prompt metadata permits only displayText, empty comments/attachments, and the approved agent/model echo.");
                return false;
            }

            switch (property.Name)
            {
                case "displayText":
                    if (property.Value.ValueKind != JsonValueKind.String
                        || Encoding.UTF8.GetByteCount(property.Value.GetString() ?? string.Empty) > options.MaxPromptTextBytes)
                    {
                        rejection = new OpenCodeApiPolicyRejection("metadata-denied", "Prompt metadata displayText must be a bounded string.");
                        return false;
                    }

                    break;
                case "comments":
                    if (property.Value.ValueKind != JsonValueKind.Array || property.Value.GetArrayLength() != 0)
                    {
                        rejection = new OpenCodeApiPolicyRejection("metadata-denied", "Prompt metadata comments and attachments must be empty arrays in the first relay slice.");
                        return false;
                    }

                    break;
                case "attachments":
                    if (property.Value.ValueKind != JsonValueKind.Array || property.Value.GetArrayLength() > 8
                        || !property.Value.EnumerateArray().All(IsDocumentAttachment))
                    {
                        rejection = new OpenCodeApiPolicyRejection("metadata-denied", "Attachments must reference bounded HUB document uploads.");
                        return false;
                    }

                    break;
                case "agent":
                    var agent = property.Value.ValueKind == JsonValueKind.String ? property.Value.GetString() : null;
                    if (agent is null || agent.Length > 128 || agent.Any(char.IsControl) || !options.ApprovedAgents.Contains(agent))
                    {
                        rejection = new OpenCodeApiPolicyRejection("agent-not-approved", "The prompt metadata agent is not approved for this relay runtime.");
                        return false;
                    }

                    break;
                case "model":
                    // The pinned composer echoes the selection in its own shape ({providerID, modelID, variant?}),
                    // unlike the session model endpoints, whose wire object uses {providerID, id, variant?}.
                    if (!TryValidateModelEcho(property.Value, options))
                    {
                        rejection = new OpenCodeApiPolicyRejection("model-not-approved", "The prompt metadata model is not approved for this relay runtime.");
                        return false;
                    }

                    break;
            }
        }

        return true;
    }

    private static bool IsDocumentAttachment(JsonElement attachment)
    {
        return attachment.ValueKind == JsonValueKind.Object
            && attachment.EnumerateObject().Count() == 3
            && TryGetSingle(attachment, "path", out var path) && path.ValueKind == JsonValueKind.String
            && path.GetString() is { Length: >= 41 and <= 47 } value && value.StartsWith("input/", StringComparison.Ordinal)
            && value[38] == '.' && value.AsSpan(6, 32).ToArray().All(Uri.IsHexDigit)
            && IsInputDocumentExtension(value[39..])
            && TryGetSingle(attachment, "name", out var name) && name.ValueKind == JsonValueKind.String
            && name.GetString() is { Length: > 0 and <= 255 } filename && !filename.Any(char.IsControl)
            && TryGetSingle(attachment, "mime", out var mime) && mime.ValueKind == JsonValueKind.String
            && mime.GetString() is { Length: <= 150 } mediaType && !mediaType.Any(char.IsControl);
    }

    private static bool IsInputDocumentExtension(string extension) =>
        extension is "png" or "jpg" or "jpeg" or "webp" or "gif"
        or "docx" or "xlsx" or "pptx" or "pdf" or "eml" or "txt" or "md" or "markdown" or "csv" or "tsv" or "log" or "json" or "xml" or "yaml" or "yml";

    private static bool TryValidatePromptFiles(JsonElement files)
    {
        if (files.GetArrayLength() > 6)
        {
            return false;
        }

        foreach (var file in files.EnumerateArray())
        {
            var propertyCount = file.EnumerateObject().Count();
            if (file.ValueKind != JsonValueKind.Object
                || propertyCount is not (2 or 3)
                || !TryGetSingle(file, "uri", out var uriElement)
                || !TryGetSingle(file, "name", out var nameElement)
                || uriElement.ValueKind != JsonValueKind.String
                || nameElement.ValueKind != JsonValueKind.String)
            {
                return false;
            }

            var hasMime = TryGetSingle(file, "mime", out var mimeElement);
            if (hasMime && mimeElement.ValueKind != JsonValueKind.String)
            {
                return false;
            }

            var uriText = uriElement.GetString() ?? string.Empty;
            var mime = hasMime ? mimeElement.GetString() ?? string.Empty : string.Empty;
            var name = nameElement.GetString() ?? string.Empty;
            if (uriText.Length is 0 or > 4096
                || name.Length is 0 or > 255
                || name.Any(char.IsControl)
                || !Uri.TryCreate(uriText, UriKind.Absolute, out var uri)
                || !uri.IsFile
                || uri.AbsoluteUri.Length != uriText.Length)
            {
                return false;
            }

            var localPath = uri.LocalPath;
            if (localPath.Length is 0 or > 1024
                || localPath.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).Any(part => part == ".."))
            {
                return false;
            }

            var directoryName = Path.GetFileName(Path.GetDirectoryName(localPath));
            var fileName = Path.GetFileName(localPath);
            var extension = Path.GetExtension(fileName).TrimStart('.').ToLowerInvariant();
            var expectedMime = extension switch
            {
                "png" => "image/png",
                "jpg" or "jpeg" => "image/jpeg",
                "webp" => "image/webp",
                "gif" => "image/gif",
                _ => string.Empty,
            };
            if (!string.Equals(directoryName, "input", StringComparison.OrdinalIgnoreCase)
                || fileName.Length != 33 + extension.Length
                || !fileName.AsSpan(0, 32).ToArray().All(Uri.IsHexDigit)
                || fileName.Any(char.IsUpper)
                || expectedMime.Length == 0
                || (hasMime && !string.Equals(mime, expectedMime, StringComparison.Ordinal)))
            {
                return false;
            }
        }

        return true;
    }

    private static void WriteNormalizedPromptFiles(Utf8JsonWriter writer, JsonElement files)
    {
        writer.WriteStartArray();
        foreach (var file in files.EnumerateArray())
        {
            var uriText = file.GetProperty("uri").GetString() ?? string.Empty;
            var name = file.GetProperty("name").GetString() ?? string.Empty;
            var mime = TryGetSingle(file, "mime", out var mimeElement) && mimeElement.ValueKind == JsonValueKind.String
                ? mimeElement.GetString() ?? string.Empty
                : string.Empty;
            if (mime.Length == 0)
            {
                var localPath = new Uri(uriText, UriKind.Absolute).LocalPath;
                mime = Path.GetExtension(localPath).TrimStart('.').ToLowerInvariant() switch
                {
                    "png" => "image/png",
                    "jpg" or "jpeg" => "image/jpeg",
                    "webp" => "image/webp",
                    "gif" => "image/gif",
                    _ => string.Empty,
                };
            }

            writer.WriteStartObject();
            writer.WriteString("uri", uriText);
            writer.WriteString("mime", mime);
            writer.WriteString("name", name);
            writer.WriteEndObject();
        }

        writer.WriteEndArray();
    }

    private static void WriteNormalizedPromptMetadata(Utf8JsonWriter writer, JsonElement metadata)
    {
        writer.WriteStartObject();
        foreach (var property in metadata.EnumerateObject())
        {
            if (property.Name == "comments")
            {
                writer.WritePropertyName(property.Name);
                writer.WriteStartArray();
                writer.WriteEndArray();
                continue;
            }

            writer.WritePropertyName(property.Name);
            property.Value.WriteTo(writer);
        }

        writer.WriteEndObject();
    }

    private static bool TryValidateModel(JsonElement model, OpenCodeApiPolicyOptions options, out JsonElement modelJson)
    {
        modelJson = default;
        if (model.ValueKind != JsonValueKind.Object)
        {
            return false;
        }

        string? provider = null;
        string? id = null;
        string? variant = null;
        var count = 0;
        foreach (var property in model.EnumerateObject())
        {
            count++;
            if (property.Name == "providerID" && property.Value.ValueKind == JsonValueKind.String)
            {
                provider = property.Value.GetString();
            }
            else if (property.Name == "id" && property.Value.ValueKind == JsonValueKind.String)
            {
                id = property.Value.GetString();
            }
            else if (property.Name == "variant" && property.Value.ValueKind == JsonValueKind.String)
            {
                variant = property.Value.GetString();
            }
            else
            {
                return false;
            }
        }

        if (provider is null || id is null || count > 3)
        {
            return false;
        }

        var key = provider + "/" + id + (variant is null ? string.Empty : "#" + variant);
        if (!options.ApprovedModels.Contains(key))
        {
            return false;
        }

        modelJson = model.Clone();
        return true;
    }

    // The composer metadata echo keeps the selection shape {providerID, modelID, variant?}; it never carries
    // the endpoint wire key "id". Approval uses the same canonical provider/model[/variant] key either way.
    private static bool TryValidateModelEcho(JsonElement model, OpenCodeApiPolicyOptions options)
    {
        if (model.ValueKind != JsonValueKind.Object)
        {
            return false;
        }

        string? provider = null;
        string? id = null;
        string? variant = null;
        var count = 0;
        foreach (var property in model.EnumerateObject())
        {
            count++;
            if (property.Name == "providerID" && property.Value.ValueKind == JsonValueKind.String)
            {
                provider = property.Value.GetString();
            }
            else if (property.Name == "modelID" && property.Value.ValueKind == JsonValueKind.String)
            {
                id = property.Value.GetString();
            }
            else if (property.Name == "variant" && property.Value.ValueKind == JsonValueKind.String)
            {
                variant = property.Value.GetString();
            }
            else
            {
                return false;
            }
        }

        if (provider is null || id is null || count > 3)
        {
            return false;
        }

        var key = provider + "/" + id + (variant is null ? string.Empty : "#" + variant);
        return options.ApprovedModels.Contains(key);
    }

    private static bool TryValidateLocation(JsonElement location, string isolatedWorkingDirectory)
    {
        if (location.ValueKind != JsonValueKind.Object)
        {
            return false;
        }

        var count = 0;
        string? directory = null;
        foreach (var property in location.EnumerateObject())
        {
            count++;
            if (property.Name != "directory" || property.Value.ValueKind != JsonValueKind.String)
            {
                return false;
            }

            directory = property.Value.GetString();
        }

        if (count != 1 || string.IsNullOrWhiteSpace(directory))
        {
            return false;
        }

        return string.Equals(NormalizeDirectory(directory), NormalizeDirectory(isolatedWorkingDirectory), StringComparison.OrdinalIgnoreCase);
    }

    public static string NormalizeDirectory(string path)
    {
        return Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    }

    private static bool TryParseObject(byte[] body, out JsonDocument? document, out OpenCodeApiPolicyRejection? rejection)
    {
        document = null;
        rejection = null;
        try
        {
            document = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 16 });
            if (document.RootElement.ValueKind != JsonValueKind.Object)
            {
                rejection = new OpenCodeApiPolicyRejection("invalid-json", "The request body must be a JSON object.");
                document.Dispose();
                document = null;
                return false;
            }

            return true;
        }
        catch (JsonException)
        {
            rejection = new OpenCodeApiPolicyRejection("invalid-json", "The request body is malformed JSON.");
            return false;
        }
    }

    private static bool TryValidateHostLocationConstraints(
        string path,
        IReadOnlyDictionary<string, string> query,
        string isolatedWorkingDirectory)
    {
        if (path is not ("/api/location" or "/api/agent" or "/api/model/default" or "/api/provider" or "/api/model" or "/api/config" or "/api/vcs" or "/api/command" or "/api/integration" or "/api/mcp" or "/api/mcp/resource" or "/api/reference" or "/api/skill" or "/api/shell" or "/api/form"))
        {
            return true;
        }

        if (!query.TryGetValue("location[directory]", out var directory) || directory.Length == 0)
        {
            return true;
        }

        return TryNormalizeDirectory(directory, out var normalizedDirectory)
            && TryNormalizeDirectory(isolatedWorkingDirectory, out var normalizedIsolatedDirectory)
            && string.Equals(normalizedDirectory, normalizedIsolatedDirectory, StringComparison.OrdinalIgnoreCase);
    }

    private static bool TryNormalizeDirectory(string path, out string normalized)
    {
        normalized = string.Empty;
        try
        {
            normalized = NormalizeDirectory(path);
            return true;
        }
        catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return false;
        }
    }

    private static bool IsEndpointAllowed(string method, string path, IReadOnlyDictionary<string, string> query)
    {
        if (path == "/api/hub-documents/upload")
        {
            return method == "POST" && query.Count == 3
                && query.TryGetValue("id", out var id) && id.Length == 32 && id.All(Uri.IsHexDigit)
                && query.TryGetValue("ext", out var ext) && IsInputDocumentExtension(ext)
                && query.TryGetValue("last", out var last) && last is "0" or "1";
        }

        if (IsExplicitlyDenied(method, path))
        {
            return false;
        }

        if (method == "GET")
        {
            switch (path)
            {
                case "/api/info":
                case "/api/event":
                case "/api/session/active":
                    return query.Count == 0;
                case "/api/location":
                case "/api/agent":
                case "/api/model/default":
                case "/api/provider":
                    return IsOptionalLocationDirectoryQuery(query);
                case "/api/project":
                    return IsProjectListQuery(query);
                case "/api/config":
                case "/api/vcs":
                case "/api/command":
                case "/api/integration":
                case "/api/mcp":
                case "/api/mcp/resource":
                case "/api/reference":
                case "/api/skill":
                case "/api/shell":
                case "/api/form":
                    return IsOptionalLocationDirectoryQuery(query);
                case "/api/experimental/job":
                    return IsJobListQuery(query);
                case "/api/model":
                    return IsModelListQuery(query);
                case "/api/session":
                    return IsSessionListQuery(query);
            }
        }

        if (method == "POST" && path == "/api/session" && query.Count == 0)
        {
            return true;
        }

        if (TryMatchOwnedSessionAction(path, "/api/session/", out _, out var action))
        {
            return action switch
            {
                "" => method == "GET" && query.Count == 0,
                "model" => method == "POST" && query.Count == 0,
                "prompt" => method == "POST" && query.Count == 0,
                "message" => method == "GET" && IsMessageListQuery(query),
                "hub-document" => method == "POST" && query.Count == 0,
                "interrupt" => method == "POST" && (query.Count == 0
                    || query.Count == 1 && query.TryGetValue("resume", out var resume) && resume == "true"),
                "form" or "inbox" => method == "GET" && query.Count == 0,
                "permission" => method == "GET" && query.Count == 0,
                "view" => method == "POST" && query.Count == 0,
                _ => false,
            };
        }

        return TryMatchOwnedSessionAction(path, "/api/experimental/session/", out _, out var experimentalAction)
            && experimentalAction == "wait"
            && method == "POST"
            && query.Count == 0
            || query.Count == 0 && TryMatchQuestionAction(path, out _, out var reply)
                && method == (reply ? "POST" : "DELETE")
            || method == "GET" && query.Count == 0
                && TryMatchPermissionRequest(path, out _, out _, out var permissionReply) && !permissionReply;
    }

    internal static bool IsPermissionRequestId(string? value) =>
        value is { Length: 30 } && value.StartsWith("per_", StringComparison.Ordinal)
        && value.Skip(4).All(char.IsAsciiLetterOrDigit);

    internal static bool IsPermissionListPath(string path, out string? sessionId) =>
        TryMatchOwnedSessionAction(path, "/api/session/", out sessionId, out var action) && action == "permission";

    internal static bool TryMatchPermissionRequest(string path, out string? sessionId, out string? requestId, out bool reply)
    {
        sessionId = null;
        requestId = null;
        reply = false;
        if (!path.StartsWith("/api/session/", StringComparison.Ordinal))
            return false;

        var parts = path.Split('/');
        if (parts.Length is not (6 or 7) || !IsValidSessionId(parts[3]) || parts[4] != "permission"
            || !IsPermissionRequestId(parts[5]) || parts.Length == 7 && parts[6] != "reply")
            return false;

        sessionId = parts[3];
        requestId = parts[5];
        reply = parts.Length == 7;
        return true;
    }

    internal static bool TryReadPermissionDecision(byte[]? body, out string? decision)
    {
        decision = null;
        if (body is not { Length: > 0 and <= 64 })
            return false;
        try
        {
            using var json = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 2 });
            var root = json.RootElement;
            return root.ValueKind == JsonValueKind.Object && root.EnumerateObject().Count() == 1
                && root.TryGetProperty("decision", out var value) && value.ValueKind == JsonValueKind.String
                && (decision = value.GetString()) is "once" or "reject";
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static bool TryMatchQuestionAction(string path, out string? sessionId, out bool reply)
    {
        sessionId = null;
        reply = false;
        if (!path.StartsWith("/api/session/", StringComparison.Ordinal))
            return false;
        var parts = path.Split('/');
        if (parts.Length is not (6 or 7) || !IsValidSessionId(parts[3]) || parts[4] != "form"
            || parts[5].Length is <= 4 or > 64 || !parts[5].StartsWith("frm_", StringComparison.Ordinal)
            || !parts[5].Skip(4).All(char.IsAsciiLetterOrDigit)
            || parts.Length == 7 && parts[6] != "reply")
        {
            return false;
        }

        sessionId = parts[3];
        reply = parts.Length == 7;
        return true;
    }

    private static bool IsQuestionReply(byte[]? body)
    {
        if (body is null || body.Length is 0 or > 4096)
            return false;

        static bool IsAnswerString(JsonElement value) =>
            value.ValueKind == JsonValueKind.String && value.GetString()!.Length <= 512;

        try
        {
            using var json = JsonDocument.Parse(body);
            var root = json.RootElement;
            if (root.ValueKind != JsonValueKind.Object || root.EnumerateObject().Count() != 1
                || !root.TryGetProperty("answer", out var answer) || answer.ValueKind != JsonValueKind.Object)
                return false;

            var keys = new HashSet<string>(StringComparer.Ordinal);
            return answer.EnumerateObject().All(field =>
                (field.Name is "q0" or "q1" or "q2" or "q3") && keys.Add(field.Name)
                && (IsAnswerString(field.Value) || field.Value.ValueKind == JsonValueKind.Array
                    && field.Value.GetArrayLength() <= 8 && field.Value.EnumerateArray().All(IsAnswerString)));
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static bool IsExplicitlyDenied(string method, string path)
    {
        // These families are denied as a whole, but their exact read-only catalog roots are
        // part of the reviewed GUI bootstrap surface. The broker projects most of them without
        // forwarding the request to OpenCode at all.
        var exactReadOnlyCatalogRoot = method == "GET"
            && path is "/api/location" or "/api/project" or "/api/config" or "/api/vcs" or "/api/command"
                or "/api/integration" or "/api/mcp" or "/api/mcp/resource" or "/api/skill" or "/api/shell" or "/api/form";

        foreach (var segment in path.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (ExplicitlyDeniedSegments.Contains(segment, StringComparer.Ordinal)
                && !(exactReadOnlyCatalogRoot && segment is "location" or "project" or "config" or "vcs" or "command" or "integration" or "mcp" or "skill" or "shell" or "form"))
            {
                return true;
            }
        }

        // The generic GUI relay never writes permissions. Web replies use the separate trusted path.
        if (method != "GET"
            && path.Split('/', StringSplitOptions.RemoveEmptyEntries).Contains("permission", StringComparer.Ordinal))
        {
            return true;
        }

        // Provider/model reads are part of the bootstrap surface, but no mutation verb is.
        return method != "GET"
            && (IsPathOrDescendant(path, "/api/provider") || IsPathOrDescendant(path, "/api/model"));
    }

    private static bool IsPathOrDescendant(string path, string prefix)
    {
        return string.Equals(path, prefix, StringComparison.Ordinal)
            || path.StartsWith(prefix + "/", StringComparison.Ordinal);
    }

    private static bool TrySplitCanonicalRequestTarget(string requestTarget, out string path, out string query)
    {
        path = string.Empty;
        query = string.Empty;
        if (string.IsNullOrEmpty(requestTarget) || requestTarget.Length > MaxRequestTargetLength)
        {
            return false;
        }

        // HTTP origin-form is ASCII. Whitespace and `#` must arrive percent-encoded in the query;
        // otherwise downstream URL parsing could interpret a different target than was validated.
        foreach (var character in requestTarget)
        {
            if (character is < (char)0x21 or (char)0x7f or > (char)0x7e || character == '#')
            {
                return false;
            }
        }

        var queryIndex = requestTarget.IndexOf('?', StringComparison.Ordinal);
        path = queryIndex < 0 ? requestTarget : requestTarget[..queryIndex];
        query = queryIndex < 0 ? string.Empty : requestTarget[(queryIndex + 1)..];
        if (queryIndex >= 0 && query.Length == 0)
        {
            return false;
        }

        if (path.Length == 0 || path[0] != '/' || path.IndexOfAny(['%', '\\']) >= 0)
        {
            return false;
        }

        var segments = path.Split('/');
        for (var index = 1; index < segments.Length; index++)
        {
            if (segments[index].Length == 0 || segments[index] is "." or "..")
            {
                return false;
            }
        }

        return true;
    }

    private static bool TryDecodeQuery(string query, out IReadOnlyDictionary<string, string> parameters)
    {
        var decodedParameters = new Dictionary<string, string>(StringComparer.Ordinal);
        parameters = decodedParameters;
        if (query.Length == 0)
        {
            return true;
        }

        if (query.Length > MaxQueryLength || query[0] == '&' || query[^1] == '&')
        {
            return false;
        }

        var start = 0;
        while (start < query.Length)
        {
            var end = query.IndexOf('&', start);
            if (end < 0)
            {
                end = query.Length;
            }

            var length = end - start;
            if (length == 0 || decodedParameters.Count >= MaxQueryParameterCount)
            {
                return false;
            }

            var segment = query[start..end];
            var equalsIndex = segment.IndexOf('=', StringComparison.Ordinal);
            if (equalsIndex <= 0)
            {
                return false;
            }

            if (!TryDecodeQueryComponent(segment[..equalsIndex], out var key)
                || !TryDecodeQueryComponent(segment[(equalsIndex + 1)..], out var value)
                || key.Length == 0
                || key.Length > MaxQueryKeyLength
                || value.Length > MaxQueryValueLength
                || !decodedParameters.TryAdd(key, value))
            {
                return false;
            }

            start = end + 1;
        }

        return true;
    }

    private static bool TryDecodeQueryComponent(string encoded, out string decoded)
    {
        decoded = string.Empty;
        using var bytes = new MemoryStream(encoded.Length);
        var ordinaryStart = 0;
        for (var index = 0; index < encoded.Length; index++)
        {
            var character = encoded[index];
            if (character is not ('%' or '+'))
            {
                continue;
            }

            if (!TryWriteOrdinaryQueryBytes(encoded, ordinaryStart, index - ordinaryStart, bytes))
            {
                return false;
            }

            if (character == '+')
            {
                bytes.WriteByte((byte)' ');
            }
            else
            {
                if (index + 2 >= encoded.Length)
                {
                    return false;
                }

                var high = HexValue(encoded[index + 1]);
                var low = HexValue(encoded[index + 2]);
                if (high < 0 || low < 0)
                {
                    return false;
                }

                bytes.WriteByte((byte)((high << 4) | low));
                index += 2;
            }

            ordinaryStart = index + 1;
        }

        if (!TryWriteOrdinaryQueryBytes(encoded, ordinaryStart, encoded.Length - ordinaryStart, bytes))
        {
            return false;
        }

        try
        {
            decoded = StrictUtf8.GetString(bytes.ToArray());
        }
        catch (DecoderFallbackException)
        {
            return false;
        }

        return !decoded.Any(char.IsControl);
    }

    private static bool TryWriteOrdinaryQueryBytes(string encoded, int start, int count, MemoryStream output)
    {
        for (var index = start; index < start + count; index++)
        {
            var character = encoded[index];
            if (character is < (char)0x21 or (char)0x7f or > (char)0x7e || character == '#')
            {
                return false;
            }

            output.WriteByte((byte)character);
        }

        return true;
    }

    private static int HexValue(char character)
    {
        if (character is >= '0' and <= '9')
        {
            return character - '0';
        }

        if (character is >= 'a' and <= 'f')
        {
            return character - 'a' + 10;
        }

        if (character is >= 'A' and <= 'F')
        {
            return character - 'A' + 10;
        }

        return -1;
    }

    private static bool IsOptionalLocationDirectoryQuery(IReadOnlyDictionary<string, string> query)
    {
        return query.Count == 0
            || (query.Count == 1
                && query.TryGetValue("location[directory]", out var directory)
                && (directory.Length == 0 || IsBoundedDirectory(directory)));
    }

    private static bool IsProjectListQuery(IReadOnlyDictionary<string, string> query)
    {
        return query.Count == 0
            || (query.Count == 1
                && query.TryGetValue("archived", out var archived)
                && IsBooleanString(archived));
    }

    private static bool IsModelListQuery(IReadOnlyDictionary<string, string> query)
    {
        if (query.Count is < 1 or > 2
            || !query.TryGetValue("location[directory]", out var directory)
            || (directory.Length != 0 && !IsBoundedDirectory(directory)))
        {
            return false;
        }

        return query.Count == 1
            || (query.TryGetValue("types", out var types) && IsBoundedToken(types, MaxModelTypeLength));
    }

    private static bool IsJobListQuery(IReadOnlyDictionary<string, string> query)
    {
        foreach (var (key, value) in query)
        {
            var valid = key switch
            {
                "sessionID" => value == "null" || IsValidSessionId(value),
                "status" => value is "running" or "pending" or "completed" or "failed" or "interrupted",
                "descendants" => value is "true" or "false",
                "limit" => IsBoundedPositiveInteger(value, 200),
                _ => false,
            };
            if (!valid)
            {
                return false;
            }
        }

        return true;
    }

    private static bool IsSessionListQuery(IReadOnlyDictionary<string, string> query)
    {
        foreach (var (key, value) in query)
        {
            var valid = key switch
            {
                "limit" => IsBoundedPositiveInteger(value, MaxSessionPageLimit),
                "order" => IsOrder(value),
                "search" => value.Length <= MaxSearchLength,
                "parentID" => value == "null" || IsValidSessionId(value),
                "archived" => IsBooleanString(value),
                "directory" => IsBoundedDirectory(value),
                "project" => IsBoundedToken(value, MaxProjectLength),
                "subpath" => value.Length <= MaxSubpathLength,
                "cursor" => IsBoundedToken(value, MaxCursorLength),
                _ => false,
            };
            if (!valid)
            {
                return false;
            }
        }

        return true;
    }

    private static bool IsMessageListQuery(IReadOnlyDictionary<string, string> query)
    {
        var hasCursor = false;
        var hasOrder = false;
        foreach (var (key, value) in query)
        {
            var valid = key switch
            {
                "limit" => IsBoundedPositiveInteger(value, MaxMessagePageLimit),
                "order" => IsOrder(value),
                "cursor" => IsBoundedToken(value, MaxCursorLength),
                "type" => IsMessageType(value),
                _ => false,
            };
            if (!valid)
            {
                return false;
            }

            hasCursor |= key == "cursor";
            hasOrder |= key == "order";
        }

        // The pinned message handler explicitly rejects this combination instead of defining an order for it.
        return !hasCursor || !hasOrder;
    }

    private static bool IsBoundedPositiveInteger(string value, int maximum)
    {
        if (value.Length == 0 || value.Any(character => !char.IsAsciiDigit(character)))
        {
            return false;
        }

        return int.TryParse(value, out var parsed) && parsed > 0 && parsed <= maximum;
    }

    private static bool IsOrder(string value)
    {
        return value is "asc" or "desc";
    }

    private static bool IsBooleanString(string value)
    {
        return value is "true" or "false";
    }

    private static bool IsBoundedDirectory(string value)
    {
        // The broker treats this value as opaque. The relay additionally performs the exact
        // isolated-worktree comparison for `location[directory]` catalog queries.
        return value.Length <= MaxDirectoryLength
            && !string.IsNullOrWhiteSpace(value)
            && value != "null";
    }

    private static bool IsBoundedNonEmpty(string value, int maximumLength)
    {
        return value.Length > 0 && value.Length <= maximumLength;
    }

    private static bool IsBoundedToken(string value, int maximumLength)
    {
        return IsBoundedNonEmpty(value, maximumLength) && !value.Any(char.IsWhiteSpace);
    }

    private static bool IsMessageType(string value)
    {
        return value is "agent-switched"
            or "model-switched"
            or "location-switched"
            or "user"
            or "synthetic"
            or "system"
            or "skill"
            or "shell"
            or "assistant"
            or "compaction"
            or "idle";
    }

    private static bool TryMatchOwnedSessionAction(string path, string prefix, out string? sessionId, out string action)
    {
        sessionId = null;
        action = string.Empty;
        if (!path.StartsWith(prefix, StringComparison.Ordinal))
        {
            return false;
        }

        var remainder = path[prefix.Length..];
        var separator = remainder.IndexOf('/', StringComparison.Ordinal);
        if (separator == 0 || separator == remainder.Length - 1)
        {
            return false;
        }

        if (separator < 0)
        {
            sessionId = remainder;
        }
        else
        {
            sessionId = remainder[..separator];
            action = remainder[(separator + 1)..];
        }

        if (sessionId.Length == 0 || action.IndexOf('/', StringComparison.Ordinal) >= 0 || !IsValidSessionId(sessionId))
        {
            sessionId = null;
            action = string.Empty;
            return false;
        }

        return true;
    }

    private static bool HasProperty(JsonElement root, string name)
    {
        foreach (var property in root.EnumerateObject())
        {
            if (property.Name == name)
            {
                return true;
            }
        }

        return false;
    }

    private static bool TryGetSingle(JsonElement root, string name, out JsonElement value)
    {
        var found = false;
        value = default;
        foreach (var property in root.EnumerateObject())
        {
            if (property.Name != name)
            {
                continue;
            }

            if (found)
            {
                throw new InvalidOperationException("Duplicate JSON property " + name);
            }

            found = true;
            value = property.Value;
        }

        return found;
    }
}
