using System.Text.Json;
using System.Text.Json.Serialization;

namespace Hub.Assistant.Preflight.Core;

public static class PreflightReportWriter
{
    public const string ReportFileName = "preflight-report.json";

    private static readonly JsonSerializerOptions SerializerOptions = CreateSerializerOptions();

    public static string Serialize(PreflightReport report)
    {
        ArgumentNullException.ThrowIfNull(report);
        return JsonSerializer.Serialize(report, SerializerOptions);
    }

    public static async Task<string> WriteAtomicAsync(PreflightReport report, string outputDirectory, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(report);
        if (string.IsNullOrWhiteSpace(outputDirectory) || !Path.IsPathFullyQualified(outputDirectory))
        {
            throw new ArgumentException("The report output directory must be fully qualified.", nameof(outputDirectory));
        }

        Directory.CreateDirectory(outputDirectory);
        var targetPath = Path.Combine(outputDirectory, ReportFileName);
        var temporaryPath = Path.Combine(outputDirectory, ".preflight-report." + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            await using (var stream = new FileStream(temporaryPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                await JsonSerializer.SerializeAsync(stream, report, SerializerOptions, cancellationToken).ConfigureAwait(false);
                await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
            }

            File.Move(temporaryPath, targetPath, overwrite: true);
            return targetPath;
        }
        finally
        {
            try
            {
                if (File.Exists(temporaryPath))
                {
                    File.Delete(temporaryPath);
                }
            }
            catch (IOException)
            {
            }
            catch (UnauthorizedAccessException)
            {
            }
        }
    }

    public static void WriteConsoleSummary(PreflightReport report, string reportPath)
    {
        ArgumentNullException.ThrowIfNull(report);
        Console.WriteLine("HUB Assistant preflight summary");
        Console.WriteLine("--------------------------------");
        foreach (var check in report.Checks)
        {
            Console.WriteLine($"[{StatusToken(check.Status),-7}] {check.Ordinal}/{report.Checks.Count} {check.Id}: {check.Detail} ({check.DurationMs} ms)");
            foreach (var errorCode in check.ErrorCodes)
            {
                Console.WriteLine($"          error: {errorCode}");
            }
        }

        Console.WriteLine("--------------------------------");
        Console.WriteLine($"overall: {StatusToken(report.OverallStatus)}; duration: {report.DurationMs} ms");
        Console.WriteLine($"report:  {reportPath}");
        Console.WriteLine($"follow-ups not covered by this foundation: {report.FollowUps.Count} (see report JSON)");
    }

    private static string StatusToken(CheckStatus status)
    {
        return status.ToString().ToUpperInvariant();
    }

    private static JsonSerializerOptions CreateSerializerOptions()
    {
        var options = new JsonSerializerOptions
        {
            WriteIndented = true,
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            DictionaryKeyPolicy = JsonNamingPolicy.CamelCase,
        };
        options.Converters.Add(new JsonStringEnumConverter(JsonNamingPolicy.CamelCase));
        return options;
    }
}
