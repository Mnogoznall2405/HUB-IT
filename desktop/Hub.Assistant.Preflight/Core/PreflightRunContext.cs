using Hub.Assistant.Preflight.Network;

namespace Hub.Assistant.Preflight.Core;

public sealed record PreflightRunContext
{
    public required string OutputDirectory { get; init; }

    public required IReadOnlyList<NetworkTarget> NetworkTargets { get; init; }

    public required string SelfExecutablePath { get; init; }

    public IReadOnlyList<string> RequestedHostStrings => NetworkTargets.Select(target => target.ToString()).ToArray();
}
