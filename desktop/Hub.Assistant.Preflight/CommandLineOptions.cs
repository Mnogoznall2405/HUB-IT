using Hub.Assistant.Preflight.Network;

namespace Hub.Assistant.Preflight;

public sealed record CommandLineOptions
{
    public required string OutputDirectory { get; init; }

    public required IReadOnlyList<NetworkTarget> NetworkTargets { get; init; }

    public bool CanaryChild { get; init; }

    public bool HelpRequested { get; init; }
}

public static class CommandLineParser
{
    public static readonly IReadOnlyList<string> DefaultHosts = ["hubit.zsgp.ru", "sso.zsgp.ru"];

    public static bool TryParse(string[] args, out CommandLineOptions? options, out string? error)
    {
        options = null;
        error = null;
        string? outputDirectory = null;
        string? hostsArgument = null;
        var canaryChild = false;
        var helpRequested = false;

        for (var index = 0; index < args.Length; index++)
        {
            var argument = args[index];
            switch (argument)
            {
                case "--canary-child":
                    canaryChild = true;
                    continue;
                case "--help":
                case "-h":
                case "/?":
                    helpRequested = true;
                    continue;
                case "--out":
                    if (!TryReadValue(args, ref index, argument, out outputDirectory, out error))
                    {
                        return false;
                    }

                    continue;
                case "--hosts":
                    if (!TryReadValue(args, ref index, argument, out hostsArgument, out error))
                    {
                        return false;
                    }

                    continue;
            }

            if (argument.StartsWith("--out=", StringComparison.Ordinal))
            {
                outputDirectory = argument["--out=".Length..];
                continue;
            }

            if (argument.StartsWith("--hosts=", StringComparison.Ordinal))
            {
                hostsArgument = argument["--hosts=".Length..];
                continue;
            }

            error = $"Unknown argument '{argument}'.";
            return false;
        }

        if (canaryChild && (outputDirectory is not null || hostsArgument is not null))
        {
            error = "--canary-child is an internal self-contained process mode and cannot be combined with --out or --hosts.";
            return false;
        }

        var selectedOutput = outputDirectory;
        if (string.IsNullOrWhiteSpace(selectedOutput))
        {
            selectedOutput = DefaultOutputDirectory();
        }

        string fullOutputDirectory;
        try
        {
            fullOutputDirectory = Path.GetFullPath(selectedOutput);
        }
        catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException)
        {
            error = $"Output directory '{selectedOutput}' is invalid: {exception.Message}";
            return false;
        }

        var hostStrings = hostsArgument is null
            ? DefaultHosts
            : hostsArgument.Split([',', ';'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (hostStrings.Count == 0)
        {
            error = "At least one network canary host is required.";
            return false;
        }

        var targets = new List<NetworkTarget>(hostStrings.Count);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var hostString in hostStrings)
        {
            if (!NetworkTarget.TryParse(hostString, out var target, out var hostError) || target is null)
            {
                error = hostError ?? $"Host entry '{hostString}' is invalid.";
                return false;
            }

            if (seen.Add(target.ToString()))
            {
                targets.Add(target);
            }
        }

        options = new CommandLineOptions
        {
            OutputDirectory = fullOutputDirectory,
            NetworkTargets = targets,
            CanaryChild = canaryChild,
            HelpRequested = helpRequested,
        };
        return true;
    }

    public static string UsageText { get; } =
        "HUBIT.Assistant.Preflight.exe [--out <dir>] [--hosts a,b]\n" +
        "\n" +
        "Runs local HUB Assistant preflight diagnostics and writes preflight-report.json.\n" +
        "  --out <dir>   Report directory (default: %LOCALAPPDATA%\\HUB-IT\\AssistantPreflight)\n" +
        "  --hosts a,b   HTTPS hosts for direct/system-proxy probes (default: hubit.zsgp.ru,sso.zsgp.ru)\n" +
        "\n" +
        "Exit codes: 0 = pass/warn, 2 = fail or blocked, 3 = usage error.";

    private static bool TryReadValue(string[] args, ref int index, string optionName, out string? value, out string? error)
    {
        value = null;
        error = null;
        if (index + 1 >= args.Length || args[index + 1].StartsWith("--", StringComparison.Ordinal))
        {
            error = $"Option {optionName} requires a value.";
            return false;
        }

        index++;
        value = args[index];
        return true;
    }

    private static string DefaultOutputDirectory()
    {
        var localApplicationData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrWhiteSpace(localApplicationData))
        {
            localApplicationData = Path.GetTempPath();
        }

        return Path.Combine(localApplicationData, "HUB-IT", "AssistantPreflight");
    }
}
