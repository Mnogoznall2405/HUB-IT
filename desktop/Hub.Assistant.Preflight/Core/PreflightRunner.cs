using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;

namespace Hub.Assistant.Preflight.Core;

public sealed class PreflightRunner
{
    private readonly IReadOnlyList<IPreflightCheck> _checks;

    public PreflightRunner(IEnumerable<IPreflightCheck> checks)
    {
        _checks = checks.ToArray();
        if (_checks.Count == 0)
        {
            throw new ArgumentException("At least one preflight check is required.", nameof(checks));
        }

        if (_checks.Select(check => check.Id).Distinct(StringComparer.Ordinal).Count() != _checks.Count)
        {
            throw new ArgumentException("Preflight check identifiers must be unique.", nameof(checks));
        }
    }

    public IReadOnlyList<string> OrderedCheckIds => _checks.Select(check => check.Id).ToArray();

    public async Task<PreflightReport> RunAsync(PreflightRunContext context, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(context);
        var started = DateTimeOffset.UtcNow;
        var stopwatch = Stopwatch.StartNew();
        var results = new List<CheckResult>(_checks.Count);
        for (var index = 0; index < _checks.Count; index++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var check = _checks[index];
            var checkStopwatch = Stopwatch.StartNew();
            CheckOutcome outcome;
            try
            {
                outcome = await check.RunAsync(context, cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception exception)
            {
                outcome = CheckOutcome.Failed(
                    "The check terminated with an unhandled exception.",
                    new Dictionary<string, object?>
                    {
                        ["exceptionType"] = exception.GetType().FullName,
                        ["exceptionMessage"] = exception.Message,
                    },
                    "UNHANDLED:" + exception.GetType().Name);
            }

            checkStopwatch.Stop();
            results.Add(new CheckResult
            {
                Ordinal = index + 1,
                Id = check.Id,
                Name = check.Name,
                Status = outcome.Status,
                Detail = outcome.Detail,
                DurationMs = checkStopwatch.ElapsedMilliseconds,
                ErrorCodes = outcome.ErrorCodes ?? [],
                Evidence = outcome.Evidence ?? new Dictionary<string, object?>(StringComparer.Ordinal),
            });
        }

        stopwatch.Stop();
        var completed = DateTimeOffset.UtcNow;
        return new PreflightReport
        {
            SchemaVersion = 1,
            Tool = CreateToolInfo(),
            StartedAtUtc = started,
            CompletedAtUtc = completed,
            DurationMs = stopwatch.ElapsedMilliseconds,
            OverallStatus = CalculateOverallStatus(results),
            OutputDirectory = context.OutputDirectory,
            RequestedHosts = context.RequestedHostStrings,
            Checks = results,
            FollowUps = FollowUpGaps.Foundation,
        };
    }

    public static CheckStatus CalculateOverallStatus(IEnumerable<CheckResult> results)
    {
        var statuses = results.Select(result => result.Status).ToArray();
        if (statuses.Any(status => status is CheckStatus.Fail or CheckStatus.Blocked))
        {
            return CheckStatus.Fail;
        }

        if (statuses.Any(status => status == CheckStatus.Warn))
        {
            return CheckStatus.Warn;
        }

        return CheckStatus.Pass;
    }

    public static int ExitCodeFor(CheckStatus overallStatus)
    {
        return overallStatus is CheckStatus.Fail or CheckStatus.Blocked ? 2 : 0;
    }

    private static ToolInfo CreateToolInfo()
    {
        var assembly = Assembly.GetExecutingAssembly();
        var version = assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
            ?? assembly.GetName().Version?.ToString()
            ?? "unknown";
        return new ToolInfo
        {
            Name = "HUBIT.Assistant.Preflight",
            Version = version,
            Runtime = RuntimeInformation.FrameworkDescription,
            ProcessArchitecture = RuntimeInformation.ProcessArchitecture.ToString(),
        };
    }
}
