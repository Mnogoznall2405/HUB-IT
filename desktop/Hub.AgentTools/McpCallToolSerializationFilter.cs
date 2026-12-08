using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;

namespace Hub.AgentTools;

public sealed class McpCallToolSerializationFilter
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly AgentToolsActivityTracker? _activity;

    public McpCallToolSerializationFilter(AgentToolsActivityTracker? activity = null)
    {
        _activity = activity;
    }

    public McpRequestHandler<CallToolRequestParams, CallToolResult> Wrap(McpRequestHandler<CallToolRequestParams, CallToolResult> next)
    {
        return async (request, cancellationToken) =>
        {
            await _gate.WaitAsync(cancellationToken);
            _activity?.EnterCall();
            try
            {
                return await next(request, cancellationToken);
            }
            finally
            {
                _activity?.ExitCall();
                _gate.Release();
            }
        };
    }
}
