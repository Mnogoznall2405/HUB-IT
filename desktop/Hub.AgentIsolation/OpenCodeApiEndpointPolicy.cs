using System.Text;

namespace Hub.AgentIsolation;

/// <summary>
/// Default-deny host-side admission policy for the small OpenCode API surface used by the
/// brokered OC1 proof. The OpenCode server contains shell, PTY, filesystem, configuration,
/// plugin, credential, MCP, machine-link and update routes; those routes must remain unreachable
/// even though the pipe transport itself is authenticated.
/// </summary>
internal static class OpenCodeApiEndpointPolicy
{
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

    // The pinned SolidJS bootstrap requests at most 500 sessions per page. The pinned message API
    // additionally declares its own hard ceiling of 200 messages per page.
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

    public static string? Validate(string method, string requestTarget)
    {
        if (!TrySplitCanonicalRequestTarget(requestTarget, out var path, out var query))
        {
            return "The OpenCode API request target must use a canonical unencoded absolute path without dot segments.";
        }

        if (IsExplicitlyDenied(method, path))
        {
            return "The OpenCode API endpoint is explicitly denied because it belongs to a local execution, configuration, mutation, sharing, debug, plugin, machine-link, filesystem, credential, MCP, or permission route family.";
        }

        if (!TryDecodeQuery(query, out var queryParameters))
        {
            return "The OpenCode API query is malformed, duplicated, too large, or contains control characters.";
        }

        if (IsAllowedEndpoint(method, path, queryParameters))
        {
            return null;
        }

        return "The OpenCode API endpoint is outside the broker default-deny allowlist.";
    }

    private static bool IsAllowedEndpoint(string method, string path, IReadOnlyDictionary<string, string> query)
    {
        if (string.Equals(method, "GET", StringComparison.Ordinal))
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

        if (string.Equals(method, "POST", StringComparison.Ordinal)
            && path == "/api/session"
            && query.Count == 0)
        {
            return true;
        }

        if (TryMatchSessionResource(path, "/api/session/", out _, out var action))
        {
            return action switch
            {
                "" => string.Equals(method, "GET", StringComparison.Ordinal) && query.Count == 0,
                "model" => string.Equals(method, "POST", StringComparison.Ordinal) && query.Count == 0,
                "prompt" => string.Equals(method, "POST", StringComparison.Ordinal) && query.Count == 0,
                "message" => string.Equals(method, "GET", StringComparison.Ordinal) && IsMessageListQuery(query),
                "interrupt" => string.Equals(method, "POST", StringComparison.Ordinal) && query.Count == 0,
                "form" => string.Equals(method, "GET", StringComparison.Ordinal) && query.Count == 0,
                "permission" => string.Equals(method, "GET", StringComparison.Ordinal) && query.Count == 0,
                "view" => string.Equals(method, "POST", StringComparison.Ordinal) && query.Count == 0,
                _ => false,
            };
        }

        if (TryMatchSessionResource(path, "/api/experimental/session/", out _, out var experimentalAction))
        {
            return experimentalAction == "wait"
                && string.Equals(method, "POST", StringComparison.Ordinal)
                && query.Count == 0;
        }

        return false;
    }

    private static bool IsExplicitlyDenied(string method, string path)
    {
        // `/api/location` and `/api/project` are dangerous families as a whole, but their two exact
        // read-only catalog roots are part of the reviewed GUI bootstrap. Every descendant, mutation,
        // malformed query, or additional parameter still fails closed through the positive allowlist.
        var exactReadOnlyLocationOrProjectRoot = string.Equals(method, "GET", StringComparison.Ordinal)
            && (path == "/api/location" || path == "/api/project");

        foreach (var segment in path.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (ExplicitlyDeniedSegments.Contains(segment, StringComparer.Ordinal)
                && !(exactReadOnlyLocationOrProjectRoot && segment is "location" or "project"))
            {
                return true;
            }
        }

        // Permission reads are a reviewed read-only session surface, but every write verb that could
        // grant, reply to, or mutate permissions stays explicitly denied as a family.
        if (!string.Equals(method, "GET", StringComparison.Ordinal)
            && path.Split('/', StringSplitOptions.RemoveEmptyEntries).Contains("permission", StringComparer.Ordinal))
        {
            return true;
        }

        // Provider/model reads are part of the proven bootstrap surface, but no mutation verb is.
        if (!string.Equals(method, "GET", StringComparison.Ordinal)
            && (IsPathOrDescendant(path, "/api/provider") || IsPathOrDescendant(path, "/api/model")))
        {
            return true;
        }

        return false;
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
        if (requestTarget.Length == 0 || requestTarget.Length > MaxRequestTargetLength)
        {
            return false;
        }

        // HTTP origin-form is ASCII. In particular, whitespace and `#` must arrive percent-encoded;
        // otherwise the shim URL parser could interpret a different target than this policy validated.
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
                && IsBoundedDirectory(directory));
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
            || !IsBoundedDirectory(directory))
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
                "sessionID" => value == "null" || IsSessionId(value),
                "status" => value is "running" or "pending" or "completed" or "failed" or "interrupted",
                "descendants" => IsBooleanString(value),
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
                "parentID" => value == "null" || IsSessionId(value),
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
        // The directory is opaque to this host-side policy (the relay performs the exact isolated-worktree
        // comparison), but it must still be a plausible directory rather than whitespace or the schema's
        // null sentinel. Rooting differs across supported upstream platforms and is validated by the server.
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

    private static bool TryMatchSessionResource(string path, string prefix, out string sessionId, out string action)
    {
        sessionId = string.Empty;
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

        if (sessionId.Length == 0 || action.IndexOf('/', StringComparison.Ordinal) >= 0 || !IsSessionId(sessionId))
        {
            sessionId = string.Empty;
            action = string.Empty;
            return false;
        }

        return true;
    }

    private static bool IsSessionId(string value)
    {
        // OpenCode generates `ses_` followed by exactly 26 alphanumeric identifier characters.
        // The broker only needs freshly generated sessions in the isolated workspace, so do not
        // widen the path template to arbitrary legacy/session-like strings.
        if (value.Length != 30 || !value.StartsWith("ses_", StringComparison.Ordinal))
        {
            return false;
        }

        for (var index = 4; index < value.Length; index++)
        {
            if (!char.IsAsciiLetterOrDigit(value[index]))
            {
                return false;
            }
        }

        return true;
    }
}
