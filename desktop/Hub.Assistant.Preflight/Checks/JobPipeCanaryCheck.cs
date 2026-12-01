using Hub.Assistant.Preflight.Core;
using Hub.Assistant.Preflight.Isolation;

namespace Hub.Assistant.Preflight.Checks;

public sealed class JobPipeCanaryCheck : IPreflightCheck
{
    public string Id => "isolation.job-pipe-canary";

    public string Name => "AppContainer job object and anonymous-pipe self-reexec canary";

    public Task<CheckOutcome> RunAsync(PreflightRunContext context, CancellationToken cancellationToken)
    {
        return JobPipeCanaryRunner.RunAsync(context.SelfExecutablePath, cancellationToken);
    }
}
