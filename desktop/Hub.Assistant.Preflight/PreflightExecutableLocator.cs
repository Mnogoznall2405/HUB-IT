namespace Hub.Assistant.Preflight;

public static class PreflightExecutableLocator
{
    public const string ExpectedFileName = "HUBIT.Assistant.Preflight.exe";

    public static string Resolve()
    {
        var processPath = Environment.ProcessPath;
        if (!string.IsNullOrWhiteSpace(processPath)
            && string.Equals(Path.GetFileName(processPath), ExpectedFileName, StringComparison.OrdinalIgnoreCase)
            && File.Exists(processPath))
        {
            return Path.GetFullPath(processPath);
        }

        var baseDirectoryCandidate = Path.Combine(AppContext.BaseDirectory, ExpectedFileName);
        if (File.Exists(baseDirectoryCandidate))
        {
            return Path.GetFullPath(baseDirectoryCandidate);
        }

        throw new InvalidOperationException(
            "The canary requires the apphost executable " + ExpectedFileName + " next to the preflight assembly; invocation through dotnet.exe or another host is not supported.");
    }
}
