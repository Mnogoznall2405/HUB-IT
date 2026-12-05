using Hub.Assistant.Preflight.Core;

namespace Hub.Assistant.Preflight.Tests;

internal static class TestContext
{
    internal static PreflightRunContext Create(string? executablePath = null)
    {
        return new PreflightRunContext
        {
            OutputDirectory = Path.Combine(Path.GetTempPath(), "HUBIT.Preflight.Tests"),
            NetworkTargets = [],
            SelfExecutablePath = executablePath ?? Path.Combine(Path.GetTempPath(), "HUBIT.Assistant.Preflight.exe"),
        };
    }
}
