using System.Reflection;

namespace Hub.Desktop.OpenCode;

/// <summary>
/// Build-kit identity embedded by MSBuild for the artifact set shipped with the binary.
/// Production artifact resolution refuses an unstamped build.
/// </summary>
internal static class OpenCodeKitIdentity
{
    public static string ExpectedKitId { get; } = typeof(OpenCodeKitIdentity).Assembly
        .GetCustomAttributes<AssemblyMetadataAttribute>()
        .SingleOrDefault(attribute => attribute.Key == "OpenCodeKitId")?.Value ?? string.Empty;
}
