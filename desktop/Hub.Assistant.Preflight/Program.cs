using Hub.Assistant.Preflight.Checks;
using Hub.Assistant.Preflight.Core;

namespace Hub.Assistant.Preflight;

public static class Program
{
    public static async Task<int> Main(string[] args)
    {
        if (!CommandLineParser.TryParse(args, out var options, out var parseError) || options is null)
        {
            Console.Error.WriteLine("usage error: " + (parseError ?? "invalid command line"));
            Console.Error.WriteLine(CommandLineParser.UsageText);
            return 3;
        }

        if (options.HelpRequested)
        {
            Console.WriteLine(CommandLineParser.UsageText);
            return 0;
        }

        if (options.CanaryChild)
        {
            return CanaryChild.Run();
        }

        try
        {
            Directory.CreateDirectory(options.OutputDirectory);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            Console.Error.WriteLine("preflight output directory is not writable: " + exception.Message);
            return 2;
        }

        try
        {
            var context = new PreflightRunContext
            {
                OutputDirectory = options.OutputDirectory,
                NetworkTargets = options.NetworkTargets,
                SelfExecutablePath = PreflightExecutableLocator.Resolve(),
            };
            var runner = new PreflightRunner(PreflightCheckCatalog.CreateFoundationChecks());
            var report = await runner.RunAsync(context, CancellationToken.None).ConfigureAwait(false);
            string reportPath;
            try
            {
                reportPath = await PreflightReportWriter.WriteAtomicAsync(report, options.OutputDirectory, CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
            {
                Console.Error.WriteLine("failed to write preflight-report.json: " + exception.Message);
                return 2;
            }

            PreflightReportWriter.WriteConsoleSummary(report, reportPath);
            return PreflightRunner.ExitCodeFor(report.OverallStatus);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            Console.Error.WriteLine("preflight terminated before a report could be produced: " + exception.Message);
            return 2;
        }
    }
}
