namespace Hub.Desktop.OpenCode;

/// <summary>
/// Evidence-backed identity of one GUI bridge user generation. This is deliberately not a boolean
/// authentication flag and not a bearer token; server-issued bind tickets can implement the same boundary later.
/// </summary>
public sealed record OpenCodeUserBinding(
    long HubUserId,
    string HubUsername,
    long? SessionGeneration,
    string WindowsUsername)
{
    public string RuntimeKey => string.Create(
        System.Globalization.CultureInfo.InvariantCulture,
        $"u{HubUserId}:g{(SessionGeneration ?? 0)}:w{WindowsUsername}");
}

public sealed record OpenCodeUserBindingEvidence(
    long HubUserId,
    string HubUsername,
    long? SessionGeneration);

public interface IOpenCodeUserBindingIssuer
{
    OpenCodeUserBinding Issue(OpenCodeUserBindingEvidence evidence, string windowsUsername);
    void Revoke(OpenCodeUserBinding binding);
}

/// <summary>First-slice issuer: validates structured evidence and Windows username as separate evidence.</summary>
public sealed class StructuredOpenCodeUserBindingIssuer : IOpenCodeUserBindingIssuer
{
    public OpenCodeUserBinding Issue(OpenCodeUserBindingEvidence evidence, string windowsUsername)
    {
        ArgumentNullException.ThrowIfNull(evidence);
        if (evidence.HubUserId <= 0)
        {
            throw new ArgumentException("A positive HUB user id is required.", nameof(evidence));
        }

        if (!IsValidUsername(evidence.HubUsername) || !IsValidUsername(windowsUsername))
        {
            throw new ArgumentException("Non-empty bounded usernames without control characters are required.", nameof(evidence));
        }

        if (evidence.SessionGeneration is < 0)
        {
            throw new ArgumentException("Session generation cannot be negative.", nameof(evidence));
        }

        return new OpenCodeUserBinding(
            evidence.HubUserId,
            evidence.HubUsername.Trim(),
            evidence.SessionGeneration,
            windowsUsername.Trim());
    }

    public void Revoke(OpenCodeUserBinding binding)
    {
        ArgumentNullException.ThrowIfNull(binding);
        // The first slice stores no bearer tokens or cookies. Runtime disposal is the revocation effect.
    }

    private static bool IsValidUsername(string? value)
    {
        return !string.IsNullOrWhiteSpace(value)
            && value.Trim().Length <= 128
            && !value.Any(char.IsControl);
    }
}
