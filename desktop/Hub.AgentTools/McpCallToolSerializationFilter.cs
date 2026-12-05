using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;

namespace Hub.AgentTools;

public sealed class McpCallToolSerializationFilter
{
    private readonly SemaphoreSlim _gate = new(1, 1);

    public McpRequestHandler<CallToolRequestParams, CallToolResult> Wrap(McpRequestHandler<CallToolRequestParams, CallToolResult> next)
    {
        return async (request, cancellationToken) =>
        {
            await _gate.WaitAsync(cancellationToken);
            try
            {
                return await next(request, cancellationToken);
            }
            finally
            {
                _gate.Release();
            }
        };
    }
}
