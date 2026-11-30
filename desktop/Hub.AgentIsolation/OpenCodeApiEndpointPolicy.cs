namespace Hub.AgentIsolation;

/// <summary>
/// Default-deny host-side admission policy for the small OpenCode API surface used by the
/// brokered OC1 proof. The OpenCode server contains shell, PTY, filesystem, configuration,
/// plugin, credential, MCP, machine-link and update routes; those routes must remain unreachable
/// even though the pipe transport itself is authenticated.
/// </summary>
internal static class OpenCodeApiEndpointPolicy
{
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
        "permission",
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

        if (IsAllowedEndpoint(method, path, query))
        {
            return null;
        }

        return "The OpenCode API endpoint is outside the broker default-deny allowlist.";
    }

    private static bool IsAllowedEndpoint(string method, string path, string query)
    {
        if (query.Length == 0)
        {
            if (string.Equals(method, "GET", StringComparison.Ordinal)
                && (path == "/api/info" || path == "/api/event" || path == "/api/session"))
            {
                return true;
            }

            if (string.Equals(method, "POST", StringComparison.Ordinal) && path == "/api/session")
            {
                return true;
            }
        }

        if (string.Equals(method, "GET", StringComparison.Ordinal)
            && (path == "/api/provider" || path == "/api/model")
            && IsLocationDirectoryQuery(query))
        {
            return true;
        }

        if (query.Length != 0)
        {
            return false;
        }

        if (TryMatchSessionAction(path, "/api/session/", out var action))
        {
            return action switch
            {
                "prompt" => string.Equals(method, "POST", StringComparison.Ordinal),
                "message" => string.Equals(method, "GET", StringComparison.Ordinal),
                "interrupt" => string.Equals(method, "POST", StringComparison.Ordinal),
                _ => false,
            };
        }

        if (TryMatchSessionAction(path, "/api/experimental/session/", out var experimentalAction))
        {
            return experimentalAction == "wait" && string.Equals(method, "POST", StringComparison.Ordinal);
        }

        return false;
    }

    private static bool IsExplicitlyDenied(string method, string path)
    {
        foreach (var segment in path.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (ExplicitlyDeniedSegments.Contains(segment, StringComparer.Ordinal))
            {
                return true;
            }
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
        var queryIndex = requestTarget.IndexOf('?', StringComparison.Ordinal);
        path = queryIndex < 0 ? requestTarget : requestTarget[..queryIndex];
        query = queryIndex < 0 ? string.Empty : requestTarget[(queryIndex + 1)..];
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

    private static bool IsLocationDirectoryQuery(string query)
    {
        if (query.Length == 0)
        {
            return true;
        }

        var parts = query.Split('&');
        if (parts.Length != 1)
        {
            return false;
        }

        var equalsIndex = parts[0].IndexOf('=', StringComparison.Ordinal);
        if (equalsIndex <= 0 || equalsIndex == parts[0].Length - 1)
        {
            return false;
        }

        if (!TryDecodeQueryComponent(parts[0][..equalsIndex], out var key)
            || !TryDecodeQueryComponent(parts[0][(equalsIndex + 1)..], out var value))
        {
            return false;
        }

        return key == "location[directory]" && value.Length > 0;
    }

    private static bool TryDecodeQueryComponent(string value, out string decoded)
    {
        decoded = string.Empty;
        for (var index = 0; index < value.Length; index++)
        {
            if (value[index] != '%')
            {
                continue;
            }

            if (index + 2 >= value.Length
                || !Uri.IsHexDigit(value[index + 1])
                || !Uri.IsHexDigit(value[index + 2]))
            {
                return false;
            }

            index += 2;
        }

        try
        {
            decoded = Uri.UnescapeDataString(value);
        }
        catch (UriFormatException)
        {
            return false;
        }

        return !decoded.Any(char.IsControl);
    }

    private static bool TryMatchSessionAction(string path, string prefix, out string action)
    {
        action = string.Empty;
        if (!path.StartsWith(prefix, StringComparison.Ordinal))
        {
            return false;
        }

        var remainder = path[prefix.Length..];
        var separator = remainder.IndexOf('/', StringComparison.Ordinal);
        if (separator <= 0 || separator == remainder.Length - 1)
        {
            return false;
        }

        var sessionId = remainder[..separator];
        action = remainder[(separator + 1)..];
        if (action.IndexOf('/', StringComparison.Ordinal) >= 0 || !IsSessionId(sessionId))
        {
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
