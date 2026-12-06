namespace Hub.Assistant.Preflight.Network;

public sealed record NetworkTarget(string Host, int Port, Uri Uri)
{
    public override string ToString()
    {
        return Port == 443 ? Host : $"{Host}:{Port}";
    }

    public static bool TryParse(string value, out NetworkTarget? target, out string? error)
    {
        target = null;
        error = null;
        if (string.IsNullOrWhiteSpace(value))
        {
            error = "Host entries must be non-empty.";
            return false;
        }

        var trimmed = value.Trim();
        Uri uri;
        if (trimmed.Contains("://", StringComparison.Ordinal))
        {
            if (!Uri.TryCreate(trimmed, UriKind.Absolute, out uri!))
            {
                error = $"Host entry '{trimmed}' is not a valid URI.";
                return false;
            }

            if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            {
                error = $"Host entry '{trimmed}' must use HTTPS; HTTP and other schemes are outside the network canary scope.";
                return false;
            }

            if (!string.IsNullOrEmpty(uri.UserInfo))
            {
                error = "Host entries must not contain credentials.";
                return false;
            }

            if (!string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment) || (uri.AbsolutePath != "/" && uri.AbsolutePath.Length != 0))
            {
                error = "Host entries must identify a host only; paths, query strings and fragments are not supported.";
                return false;
            }
        }
        else
        {
            var host = trimmed;
            var port = 443;
            var colonIndex = trimmed.LastIndexOf(':');
            if (colonIndex >= 0)
            {
                if (trimmed.IndexOf(':') != colonIndex)
                {
                    error = "IPv6 literals must be supplied as an https:// URI.";
                    return false;
                }

                host = trimmed[..colonIndex];
                if (!int.TryParse(trimmed[(colonIndex + 1)..], out port) || port <= 0 || port > 65535)
                {
                    error = $"Host entry '{trimmed}' has an invalid TCP port.";
                    return false;
                }
            }

            if (string.IsNullOrWhiteSpace(host) || Uri.CheckHostName(host) == UriHostNameType.Unknown)
            {
                error = $"Host entry '{trimmed}' is not a valid DNS host name.";
                return false;
            }

            uri = port == 443
                ? new Uri($"https://{host}/", UriKind.Absolute)
                : new Uri($"https://{host}:{port}/", UriKind.Absolute);
        }

        if (!string.IsNullOrEmpty(uri.UserInfo))
        {
            error = "Host entries must not contain credentials.";
            return false;
        }

        if (uri.Port <= 0 || uri.Port > 65535)
        {
            error = $"Host entry '{trimmed}' has an invalid TCP port.";
            return false;
        }

        target = new NetworkTarget(uri.DnsSafeHost, uri.Port, uri);
        return true;
    }
}
