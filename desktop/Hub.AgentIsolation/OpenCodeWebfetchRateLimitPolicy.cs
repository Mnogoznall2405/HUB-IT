using System.Text.RegularExpressions;

namespace Hub.AgentIsolation;

/// <summary>
/// Execution-time server authorization for public webfetch. The durable backend operation is
/// authoritative across workers and workstations; this class deliberately performs no local quota
/// accounting because process-local counters are not authoritative.
/// </summary>
public sealed class OpenCodeWebfetchRateLimitPolicy : IOpenCodeEgressPolicy, IOpenCodeEgressExecutionAuthorization
{
    private static readonly Regex OperationIdShape = new("^[0-9a-f]{32,64}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private readonly IOpenCodeEgressPolicy _inner;
    private readonly Func<OpenCodeEgressRequestMetadata, string?, CancellationToken, Task<OpenCodeWebfetchAuthorizationResult>>? _authorizationCheck;

    public OpenCodeWebfetchRateLimitPolicy(
        IOpenCodeEgressPolicy inner,
        long userId,
        int perUserHourlyLimit,
        Func<OpenCodeEgressRequestMetadata, string?, CancellationToken, Task<OpenCodeWebfetchAuthorizationResult>>? authorizationCheck = null)
    {
        _inner = inner ?? throw new ArgumentNullException(nameof(inner));
        if (userId <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(userId));
        }

        _authorizationCheck = authorizationCheck;
    }

    public ValueTask<OpenCodeEgressDecision> EvaluateAsync(
        OpenCodeEgressRequestMetadata request,
        CancellationToken cancellationToken = default) =>
        _inner.EvaluateAsync(request, cancellationToken);

    public async ValueTask<OpenCodeEgressDecision> AuthorizeExecutionAsync(
        OpenCodeEgressRequestMetadata request,
        OpenCodeEgressDecision decision,
        CancellationToken cancellationToken = default,
        string? webPermissionRequestId = null)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(decision);
        if (!decision.IsAllowed
            || decision.Permit?.NetworkScope != OpenCodeEgressNetworkScope.PublicInternetOnly
            || !string.Equals(request.Method, "GET", StringComparison.OrdinalIgnoreCase))
        {
            return decision;
        }

        if (_authorizationCheck is null || string.IsNullOrWhiteSpace(webPermissionRequestId))
        {
            return OpenCodeEgressDecision.Deny("web-permission-unavailable");
        }

        OpenCodeWebfetchAuthorizationResult authorization;
        try
        {
            authorization = await _authorizationCheck(request, webPermissionRequestId, cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            return OpenCodeEgressDecision.Deny("web-permission-unavailable");
        }

        if (!authorization.IsAuthorized)
        {
            return OpenCodeEgressDecision.Deny(string.IsNullOrWhiteSpace(authorization.DenyCode)
                ? "web-permission-unavailable"
                : authorization.DenyCode);
        }

        if (string.IsNullOrWhiteSpace(authorization.OperationId) || !OperationIdShape.IsMatch(authorization.OperationId))
        {
            return OpenCodeEgressDecision.Deny("web-operation-invalid");
        }

        return decision with { WebOperationId = authorization.OperationId };
    }
}
