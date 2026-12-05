namespace Hub.Assistant.Preflight.Core;

public interface IPreflightCheck
{
    string Id { get; }

    string Name { get; }

    Task<CheckOutcome> RunAsync(PreflightRunContext context, CancellationToken cancellationToken);
}
