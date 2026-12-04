using System.Collections.Concurrent;

namespace Hub.AgentIsolation;

public sealed class OpenCodeWebfetchRateLimitPolicy : IOpenCodeEgressPolicy, IOpenCodeEgressExecutionAuthorization
{
    private static readonly ConcurrentDictionary<long, Queue<DateTimeOffset>> Windows = new();
    private static readonly object Sync = new();

    private readonly IOpenCodeEgressPolicy _inner;
    private readonly long _userId;
    private readonly int _perUserHourlyLimit;
    private readonly Func<CancellationToken, Task<bool>>? _authorizationCheck;

    public OpenCodeWebfetchRateLimitPolicy(
        IOpenCodeEgressPolicy inner,
        long userId,
        int perUserHourlyLimit,
        Func<CancellationToken, Task<bool>>? authorizationCheck = null)
    {
        _inner = inner ?? throw new ArgumentNullException(nameof(inner));
        if (userId <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(userId));
        }

        _userId = userId;
        _perUserHourlyLimit = Math.Clamp(perUserHourlyLimit, 1, 500);
        _authorizationCheck = authorizationCheck;
    }

    public ValueTask<OpenCodeEgressDecision> EvaluateAsync(
        OpenCodeEgressRequestMetadata request,
        CancellationToken cancellationToken = default) =>
        _inner.EvaluateAsync(request, cancellationToken);

    public async ValueTask<OpenCodeEgressDecision> AuthorizeExecutionAsync(
        OpenCodeEgressRequestMetadata request,
        OpenCodeEgressDecision decision,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(decision);
        if (!decision.IsAllowed
            || decision.Permit?.NetworkScope != OpenCodeEgressNetworkScope.PublicInternetOnly
            || !string.Equals(request.Method, "GET", StringComparison.OrdinalIgnoreCase))
        {
            return decision;
        }

        if (_authorizationCheck is not null && !await _authorizationCheck(cancellationToken).ConfigureAwait(false))
        {
            return OpenCodeEgressDecision.Deny("web-permission-unavailable");
        }

        lock (Sync)
        {
            var now = DateTimeOffset.UtcNow;
            var window = Windows.GetOrAdd(_userId, _ => new Queue<DateTimeOffset>());
            while (window.Count > 0 && now - window.Peek() >= TimeSpan.FromHours(1))
            {
                window.Dequeue();
            }

            if (window.Count >= _perUserHourlyLimit)
            {
                return OpenCodeEgressDecision.Deny("web-rate-limit");
            }

            window.Enqueue(now);
        }

        return decision;
    }

    internal static void ResetForTests()
    {
        lock (Sync)
        {
            Windows.Clear();
        }
    }
}
